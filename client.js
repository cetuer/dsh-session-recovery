// DSH loads the web half through its module table. React and controls belong to the host.
window.__ModuleLoader__.load({
  id: 'dsh-session-recovery',
  factory(require) {
    const { createElement: h, useId, useRef } = require('react');
    const { Button, SegmentedControl, SettingsForm, SettingsFormModel, SettingsValueField } =
      require('@deepseek-ai/dsh-client-ui-primitives/client');
    const field = 'maxRecoveries';
    const namespace = 'sessionGuard.settings';
    const zh = {
      title: '自动续跑', limited: '限定次数', unlimited: '不限次数', off: '关闭守护',
      current: '当前生效', count: '最多 {count} 次', reset: '恢复默认',
      label: '连续自动续跑上限（次）',
      hint: '每个会话单独计数。正常完成一轮或收到你的新消息后，次数归零。',
      invalid: '请输入大于 0 的整数。例如，填 5 表示最多连续续跑 5 次。',
      warning: '持续异常时会反复请求模型，可能产生额外费用。你可以随时手动停止。',
      disabled: '关闭后不再自动拦截异常输出，也不会自动续跑。仍可手动使用会话恢复技能。',
      save: '保存', saving: '保存中…', saveFailed: '保存失败，修改已保留。请检查设置后重试。',
      readOnly: '当前配置为只读。', unavailable: '请先启用会话恢复。',
    };
    const en = {
      title: 'Automatic recovery', limited: 'Limited', unlimited: 'Unlimited', off: 'Off',
      current: 'Active', count: 'Up to {count} retries', reset: 'Reset to default',
      label: 'Consecutive retry limit',
      hint: 'Each session counts separately. A successful turn or a new message from you resets the count.',
      invalid: 'Enter a positive whole number, such as 5.',
      warning: 'Repeated failures may keep calling the model and incur additional costs. You can stop manually.',
      disabled: 'Automatic interruption and recovery are off. The manual skill remains available.',
      save: 'Save', saving: 'Saving…', saveFailed: 'Could not save. Your edits are still here. Please try again.',
      readOnly: 'Settings are read-only.', unavailable: 'Enable Session recovery to change settings.',
    };

    // Keep typed numbers distinct from mode selections, including a partially edited zero.
    const spec = {
      field,
      format(value) {
        if (value === 0) return 'off';
        if (value === 'unlimited') return 'unlimited';
        return 'limit:' + (value ?? 3);
      },
      parse(text) {
        if (text === 'off') return { kind: 'set', value: 0 };
        if (text === 'unlimited') return { kind: 'set', value: text };
        const digits = text.slice('limit:'.length);
        if (!/^[0-9]+$/.test(digits)) return undefined;
        const value = Number(digits);
        if (!Number.isSafeInteger(value) || value < 1) return undefined;
        return { kind: 'set', value };
      },
    };

    // Show the last accepted value separately from edits waiting for Save.
    function RecoverySettings({ t, useRecovery, edit, resetField, save, discard }) {
      const state = useRecovery(snapshot => snapshot);
      const id = useId();
      const { text, invalid } = state.draft;
      const mode = text.startsWith('limit:') ? 'limited' : text;
      const numericDraft = useRef('limit:3');
      const disabled = !state.writable || state.saving;
      const current = state.active.startsWith('limit:')
        ? t('count', { count: state.active.slice(6) }) : t(state.active);
      const hint = { fontSize: 13, lineHeight: 1.6, margin: '10px 0 0', color: 'var(--dsw-alias-label-secondary)' };

      // Switching modes should not lose a custom limit before the user saves.
      function changeMode(next) {
        if (mode === 'limited' && !invalid) numericDraft.current = text;
        edit(field, next === 'limited' ? numericDraft.current : next);
      }

      return h(SettingsForm, {
        labels: { save: t('save'), saving: t('saving'), saveFailed: t('saveFailed'),
          readOnly: t('readOnly'), unavailable: t('unavailable') },
        state, onSave: save, onDiscard: discard,
      },
      h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 } },
        h('h3', { style: { fontSize: 15, fontWeight: 600, margin: 0 } }, t('title')),
        h(Button, { type: 'button', size: 'sm', disabled, onClick: () => resetField(field) }, t('reset'))),
      h('p', { role: 'status', style: { ...hint, margin: '4px 0 14px' } }, t('current'), ' · ', current),
      h(SegmentedControl, {
        id, label: t('title'), disabled, value: mode, onChange: changeMode,
        options: ['limited', 'unlimited', 'off'].map(value => ({ value, label: t(value) })),
      }),
      h('div', { role: 'tabpanel', id: id + '-' + mode + '-panel', 'aria-labelledby': id + '-' + mode },
        mode === 'limited'
          ? h(SettingsValueField, { id: id + '-count', label: t('label'), hint: t('hint'), numeric: true,
            text: text.slice(6), disabled, invalid, invalidLabel: t('invalid'), overridden: false,
            onEdit: value => edit(field, 'limit:' + value.trim()) })
          : h('p', { style: hint }, t(mode === 'off' ? 'disabled' : 'warning'))));
    }

    // Bind to the existing profile row. The host serializes writes and checks the revision.
    function apply(ctx) {
      ctx.effect(() => ctx.locale.register(namespace, { zh, en }));
      const scope = ctx.configForms.get('session-guard');
      const model = new SettingsFormModel(scope, [spec]);
      const recovery = model.bind(() => ({
        ...model.shell(), draft: model.field(field), active: spec.format(scope.getSnapshot().value?.maxRecoveries),
      }));
      ctx.effect(() => () => model.dispose());
      ctx.effect(() => ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
        name: 'plugins.bundle.config', key: 'dsh-session-recovery', locale: namespace,
        inject: () => ({ hooks: { recovery }, ...model.actions() }),
      }, RecoverySettings)));
    }

    return { inject: ['slots', 'locale', 'configForms'], apply };
  },
});
