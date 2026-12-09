/**
 * The add/edit form for an mcp-client server. It keeps the text fields in local
 * state and reports the draft on save; validation and the Settings ops live in
 * the core (`client-entry.ts`). Stored header and env values are never shown:
 * they appear as the keep marker. @module
 */
import { JWT_ALGORITHMS, KEEP_SECRET, type ClientServerDraft } from '@zhangliang0115/mcp-ui-core';
import type { ReactLike } from './types.ts';

/** Props of the form. */
export interface ClientFormProps {
  readonly initial: ClientServerDraft;
  readonly isNew: boolean;
  readonly errors: readonly string[];
  onSave(draft: ClientServerDraft): void;
  onCancel(): void;
}

const SECRET_HINT = `已保存的值显示为 ${KEEP_SECRET}，保持不变即保留原值；新值可写成 \${env:变量名}，保存为对启动 DSH 时环境变量的引用，不把明文写进配置。`;
const AUTH_HINT = '只填凭据名（字母、数字、_），不是密钥本身；值放在 DSH 凭据（DSH home 的 .env）或环境变量里。与请求头 Authorization 不能同时使用。';

type ChangeEvent = { target: { value: string; checked: boolean } };

/**
 * @param react - the React functions from the module loader.
 * @returns the form component.
 */
export function createClientForm(react: ReactLike): (props: ClientFormProps) => unknown {
  const h = react.createElement;
  return function ClientServerForm(props: ClientFormProps): unknown {
    const [draft, setDraft] = react.useState<ClientServerDraft>(props.initial);
    const set = (patch: Partial<ClientServerDraft>): void => setDraft(previous => ({ ...previous, ...patch }));
    const text = (label: string, key: keyof ClientServerDraft, options: { multiline?: boolean; disabled?: boolean; hint?: string } = {}): unknown =>
      h('label', { className: 'mcp-field' },
        h('span', null, label),
        h(options.multiline === true ? 'textarea' : 'input', {
          value: String(draft[key]),
          disabled: options.disabled === true,
          onChange: (event: ChangeEvent) => set({ [key]: event.target.value } as Partial<ClientServerDraft>),
        }),
        options.hint === undefined ? null : h('small', null, options.hint));
    const select = (label: string, key: keyof ClientServerDraft, choices: readonly (readonly [string, string])[]): unknown =>
      h('label', { className: 'mcp-field' },
        h('span', null, label),
        h('select', {
          value: String(draft[key]),
          onChange: (event: ChangeEvent) => set({ [key]: event.target.value } as Partial<ClientServerDraft>),
        }, ...choices.map(([value, caption]) => h('option', { key: value, value }, caption))));
    const overrides = [['default', '跟随插件设置（默认开启）'], ['on', '开启'], ['off', '关闭']] as const;
    const isStdio = draft.transport === 'stdio';
    return h('div', { className: 'mcp-form' },
      h('h3', null, props.isNew ? '添加 mcp-client 服务器' : `编辑 mcp-client 服务器 ${props.initial.name}`),
      text('名称（1–32 位字母、数字、_ 或 -）', 'name', { disabled: !props.isNew }),
      select('传输方式', 'transport', [['stdio', 'stdio（本地进程）'], ['streamable-http', 'streamable-http（远程地址）']]),
      isStdio
        ? h('div', null,
          text('命令 command', 'command'),
          text('参数 args（每行一个）', 'argsText', { multiline: true }),
          text('工作目录 cwd（可空）', 'cwd'),
          text('环境变量 env（每行 KEY=VALUE）', 'envText', { multiline: true, hint: SECRET_HINT }))
        : h('div', null,
          text('地址 url', 'url'),
          text('请求头 headers（每行 KEY=VALUE）', 'headersText', { multiline: true, hint: SECRET_HINT }),
          select('认证 auth（不需要浏览器的 OAuth）', 'authType', [
            ['none', '不用 OAuth'],
            ['client-credentials', 'client-credentials（客户端密钥）'],
            ['private-key-jwt', 'private-key-jwt（私钥签名）'],
            ['static-jwt', 'static-jwt（预签断言）'],
          ]),
          draft.authType === 'none'
            ? null
            : h('div', null,
              text('client_id', 'clientId'),
              text('授权服务器 issuer', 'issuer'),
              text('scope（可空，空格分隔）', 'scope'),
              draft.authType === 'client-credentials' ? text('客户端密钥的凭据名 clientSecretRef', 'clientSecretRef', { hint: AUTH_HINT }) : null,
              draft.authType === 'private-key-jwt' ? text('私钥的凭据名 privateKeyRef', 'privateKeyRef', { hint: AUTH_HINT }) : null,
              draft.authType === 'private-key-jwt'
                ? select('签名算法 algorithm', 'algorithm', [['', '请选择'], ...JWT_ALGORITHMS.map(a => [a, a] as const)])
                : null,
              draft.authType === 'static-jwt' ? text('断言的凭据名 assertionRef', 'assertionRef', { hint: AUTH_HINT }) : null)),
      text('工具调用超时（毫秒，留空为 120000）', 'toolCallText'),
      text('skill 名前缀（可空，默认用服务器名）', 'skillPrefix'),
      select('订阅列表变化 listen', 'listen', overrides),
      select('发布 MCP skills', 'skills', overrides),
      h('label', { className: 'mcp-field mcp-inline' },
        h('input', {
          type: 'checkbox',
          checked: draft.enabled,
          onChange: (event: ChangeEvent) => set({ enabled: event.target.checked }),
        }),
        h('span', null, '保存后启用')),
      props.errors.length > 0
        ? h('ul', { className: 'mcp-errors', role: 'alert' }, ...props.errors.map(message => h('li', { key: message }, message)))
        : null,
      h('div', { className: 'mcp-actions' },
        h('button', { type: 'button', onClick: () => props.onSave(draft) }, '保存'),
        h('button', { type: 'button', onClick: props.onCancel }, '取消')),
    );
  };
}
