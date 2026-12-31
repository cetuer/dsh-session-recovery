import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';

// Run the shipped bundle with only the DSH registration and React boundaries substituted.
function openSettings(active = 3, options = {}) {
  const path = fileURLToPath(new URL('../client.js', import.meta.url));
  let bundle, page, registration, dictionary;
  const window = { __ModuleLoader__: { load(definition) { bundle = definition; } } };
  runInNewContext(readFileSync(path, 'utf8'), { window }, { filename: path });
  assert.equal(bundle.id, 'dsh-session-recovery');
  const ref = {};
  const react = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useId: () => 'retry',
    useRef: initial => { ref.current ??= initial; return ref; },
  };
  let draft, cleared = false;
  // The native form owns staging. The plugin supplies the actual field codec.
  class SettingsFormModel {
    constructor(scope, [spec]) {
      this.spec = spec;
      draft = spec.format(active);
    }
    bind(project) { return project; }
    shell() { return { writable: true, saving: false, ...options }; }
    field(name) {
      assert.equal(name, 'maxRecoveries');
      return { text: draft, invalid: this.spec.parse(draft) === undefined };
    }
    actions() {
      return {
        edit: (name, value) => { assert.equal(name, 'maxRecoveries'); draft = value; },
        save: () => this.spec.parse(draft),
        resetField: name => { assert.equal(name, 'maxRecoveries'); cleared = true; },
      };
    }
    dispose() {}
  }
  const ui = { SettingsFormModel, Button: 'button', SettingsForm: 'form',
    SettingsValueField: 'field', SegmentedControl: 'tabs' };
  const modules = { react, '@deepseek-ai/dsh-client-ui-primitives/client': ui };
  const plugin = bundle.factory(name => modules[name]);
  const disposers = [];
  plugin.apply({
    effect(register) { disposers.push(register()); },
    locale: { register(ns, locales) { dictionary = locales.zh; } },
    configForms: { get(id) {
      assert.equal(id, 'session-guard');
      return { getSnapshot: () => ({ value: { maxRecoveries: active } }) };
    } },
    slots: {
      inject: (name, register) => register(),
      register(r, component) { registration = r; page = component; },
    },
  });
  assert.equal(registration.name, 'plugins.bundle.config');
  assert.equal(registration.key, 'dsh-session-recovery');
  const { hooks, ...actions } = registration.inject();
  const render = () => {
    const form = page({
      ...actions, useRecovery: select => select(hooks.recovery()),
      t: (key, vars) => dictionary[key].replace('{count}', vars?.count),
    });
    const [title, status, tabs, panel] = form.children;
    return { status: status.children.join(''), tabs: tabs.props, control: panel.children[0],
      reset: title.children[1].props.onClick, save: form.props.onSave };
  };
  return { render, resetRequested: () => cleared, dispose: () => disposers[1]() };
}

test('plugin page separates active and draft limits, supports a staged reset and keeps custom edits across tabs', () => {
  const settings = openSettings(5);
  const { render } = settings;
  assert.equal(render().control.props.text, '5');
  render().control.props.onEdit(' 12 ');
  assert.equal(render().status, '当前生效 · 最多 5 次');
  assert.equal(render().save().value, 12);
  render().tabs.onChange('unlimited');
  assert.equal(render().save().value, 'unlimited');
  assert.match(render().control.children[0], /额外费用/);
  render().tabs.onChange('off');
  assert.equal(render().save().value, 0);
  assert.match(render().control.children[0], /不再自动拦截/);
  render().tabs.onChange('limited');
  assert.equal(render().control.props.text, '12');
  render().reset();
  assert.equal(settings.resetRequested(), true);
  settings.dispose();
});

for (const value of ['', '0', '-1', '1.5', '3e2', 'unlimited', '9007199254740992']) {
  test('invalid retry count cannot become a mode or a saved value: ' + JSON.stringify(value), () => {
    const { render } = openSettings();
    render().control.props.onEdit(value);
    assert.equal(render().control.props.invalid, true);
    assert.equal(render().save(), undefined);
    render().tabs.onChange('off');
    render().tabs.onChange('limited');
    assert.equal(render().save().value, 3);
  });
}

test('off and unlimited values round-trip and writes are locked while saving or read-only', () => {
  const off = openSettings(0, { writable: false }).render();
  assert.equal(off.status, '当前生效 · 关闭守护');
  assert.equal(off.tabs.disabled, true);
  const saving = openSettings('unlimited', { saving: true }).render();
  assert.equal(saving.status, '当前生效 · 不限次数');
  assert.equal(saving.tabs.disabled, true);
  assert.equal(openSettings().render().tabs.disabled, false);
});
