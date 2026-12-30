// Personal access tokens for MCP clients: the "MCP access" card on the account page.

import { api, esc, toast, fail, confirmAction, promptText } from '/shared/ui.js';

const when = (d) => (d ? new Date(`${d.replace(' ', 'T')}Z`).toLocaleDateString() : 'never');

async function createTokenFlow(container) {
  const name = await promptText('Name this token', {
    value: 'MCP token',
    okLabel: 'Next',
    minLength: 1,
    hint: 'For example, "Claude Desktop" or "My laptop". You will only see the token once.',
  });
  if (!name) return;

  let created;
  try {
    created = await api('/api/account/mcp-tokens', { method: 'POST', body: { name } });
  } catch (err) {
    if (!/password/i.test(err.message)) return fail(err);
    const password = await promptText('Confirm with your password to create a token.', {
      type: 'password',
      okLabel: 'Create token',
      minLength: 1,
      hint: 'You signed in a while ago. This makes sure it is really you.',
    });
    if (!password) return;
    try {
      created = await api('/api/account/mcp-tokens', { method: 'POST', body: { name, password } });
    } catch (err2) {
      return fail(err2);
    }
  }
  toast(`Token “${created.name}” created. Copy it now.`);
  renderMcpTokens(container, { revealed: created });
}

/** The "MCP access" card on the account page. */
export async function renderMcpTokens(container, { revealed = null } = {}) {
  let data;
  try { data = await api('/api/account/mcp-tokens'); } catch (err) { container.innerHTML = ''; return fail(err); }
  const list = data.tokens;
  const endpoint = `${location.origin}/mcp`;

  container.innerHTML = `
    <section class="security-card mcp-card">
      <div>
        <h2 class="twofa-title">MCP access ${list.length ? `<span class="pill pill-running">${list.length}</span>` : '<span class="pill">None</span>'}</h2>
        <p class="muted">Connect an AI assistant to the panel with the Model Context Protocol (MCP).
          A token acts as your account and can only manage your own servers.</p>
        <p class="muted small">Endpoint: <span class="mono">${esc(endpoint)}</span><br>
          Header: <span class="mono">Authorization: Bearer &lt;token&gt;</span></p>
        ${revealed ? `
          <div class="token-reveal">
            <p><strong>Copy “${esc(revealed.name)}” now.</strong> It won't be shown again.</p>
            <div class="cmd"><code>${esc(revealed.token)}</code><button type="button" class="btn ghost cmd-copy" data-copy-token>Copy</button></div>
            <div class="row end"><button type="button" class="btn ghost" data-dismiss-token>I saved it</button></div>
          </div>` : ''}
        ${list.length ? `
          <ul class="passkey-list token-list">
            ${list.map((t) => `
              <li data-token="${t.id}">
                <div>
                  <strong>${esc(t.name)}</strong>
                  <span class="muted small"><span class="mono">${esc(t.prefix)}…</span> · created ${esc(when(t.createdAt))} · last used ${esc(when(t.lastUsedAt))}</span>
                </div>
                <div class="row">
                  <button class="btn danger" data-remove-token>Remove</button>
                </div>
              </li>`).join('')}
          </ul>` : ''}
      </div>
      <div class="row"><button class="btn primary" data-add-token>Create token</button></div>
    </section>`;

  container.querySelector('[data-add-token]').onclick = () => createTokenFlow(container);
  if (revealed) {
    container.querySelector('[data-copy-token]').onclick = async () => {
      try {
        if (!navigator.clipboard) throw new Error('Clipboard unavailable');
        await navigator.clipboard.writeText(revealed.token);
        toast('Token copied');
      } catch {
        toast('Copy failed. Select the token and copy it manually.', 'error');
      }
    };
    container.querySelector('[data-dismiss-token]').onclick = () => renderMcpTokens(container);
  }
  container.querySelectorAll('[data-token]').forEach((li) => {
    const id = Number(li.dataset.token);
    const t = list.find((x) => x.id === id);
    li.querySelector('[data-remove-token]').onclick = async () => {
      if (!(await confirmAction(`Remove the token “${t.name}”? Anything using it stops working.`, 'Remove'))) return;
      try {
        await api(`/api/account/mcp-tokens/${encodeURIComponent(id)}`, { method: 'DELETE' });
        toast('Token removed');
        renderMcpTokens(container, { revealed: revealed?.id === id ? null : revealed });
      } catch (err) { fail(err); }
    };
  });
}
