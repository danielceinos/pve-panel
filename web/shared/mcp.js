// Personal access tokens for MCP clients on the account page.
import { api, esc, toast, fail, confirmAction } from '/shared/ui.js';

const when = (d) => (d ? new Date(`${d.replace(' ', 'T')}Z`).toLocaleDateString() : 'never');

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
        <p class="muted">Connect an AI assistant with the Model Context Protocol (MCP).
          Read-only tokens can view your account and servers. Write tokens can also change or delete your servers and backups.</p>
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
                  <span class="muted small"><span class="mono">${esc(t.prefix)}…</span> · ${t.scope === 'write' ? 'Read and write' : 'Read only'} · expires ${esc(when(t.expiresAt))} · last used ${esc(when(t.lastUsedAt))}</span>
                </div>
                <div class="row"><button type="button" class="btn danger" data-remove-token>Remove</button></div>
              </li>`).join('')}
          </ul>` : ''}
        <form data-token-form class="schedule-form">
          <label>Name <input name="name" required maxlength="60" value="MCP token"></label>
          <label>Expires after (days) <input name="days" type="number" min="1" max="${data.maxDays}" value="${data.maxDays}" required></label>
          <label class="check"><input type="checkbox" name="write"><span>Allow changes and deletion
            <span class="muted">Only select this if the assistant needs to change your servers or backups.</span></span></label>
          <label>Confirm your panel password <input name="password" type="password" autocomplete="current-password" required maxlength="200"></label>
          <p class="muted small">Token creation requires your panel password, even after a recent sign-in.</p>
          <div class="row"><button class="btn primary">Create token</button></div>
        </form>
      </div>
    </section>`;

  const form = container.querySelector('[data-token-form]');
  form.onsubmit = async (e) => {
    e.preventDefault();
    if (!form.reportValidity()) return;
    const button = form.querySelector('button');
    button.disabled = true;
    try {
      const created = await api('/api/account/mcp-tokens', { method: 'POST', body: {
        name: form.elements.name.value, password: form.elements.password.value,
        scope: form.elements.write.checked ? 'write' : 'read', expiresInDays: Number(form.elements.days.value),
      } });
      toast(`Token “${created.name}” created. Copy it now.`);
      await renderMcpTokens(container, { revealed: created });
    } catch (err) { fail(err); button.disabled = false; }
  };
  if (revealed) {
    container.querySelector('[data-copy-token]').onclick = async () => {
      try {
        if (!navigator.clipboard) throw new Error('Clipboard unavailable');
        await navigator.clipboard.writeText(revealed.token);
        toast('Token copied');
      } catch { toast('Copy failed. Select the token and copy it manually.', 'error'); }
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
