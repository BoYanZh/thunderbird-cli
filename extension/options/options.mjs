const status = document.querySelector('#status'), list = document.querySelector('#accounts');
const save = document.querySelector('#save'), connect = document.querySelector('#connect');
const permissions = messenger.runtime.getManifest().permissions;
const experimental = permissions.includes('compose.send');
const readOnly = !experimental && !permissions.includes('messagesImport');
const selectAll = document.querySelector('#select-all');
selectAll.hidden = !readOnly;
selectAll.addEventListener('click', event => {
  if (readOnly && event.isTrusted) for (const { input } of inputs) input.checked = true;
});
const capabilities = [['read', 'Read']];
if (!readOnly) capabilities.push(['draft', 'Save draft']);
if (experimental) capabilities.push(['send', 'Submit for send review']);
if (readOnly) document.querySelector('#permissions-note').textContent = 'Choose which accounts the local CLI may read. Grants persist and only apply to the accounts you select now. Anyone with access to the local CLI credential can read from those accounts.';
else if (experimental) {
  document.querySelector('#permissions-note').textContent += ' Experimental edition: Thunderbird chooses where to save drafts.';
  document.querySelector('#review-link').hidden = false;
} else document.querySelector('#permissions-note').textContent = 'Nothing is allowed until you grant it below. The CLI can read or save drafts only with the corresponding grant. Drafts go to a selected Drafts folder in the same account and may sync to its server. This edition cannot send.';
let inputs = [];
async function rpc(message) {
  const result = await messenger.runtime.sendMessage(message);
  if (!result?.ok) throw new Error(result?.code || 'UNAVAILABLE');
  return result.data;
}
async function load() {
  save.disabled = true;
  const { accounts, policy, connected } = await rpc({ type: 'configuration' });
  list.replaceChildren(); inputs = [];
  for (const account of accounts) {
    const box = document.createElement('fieldset'), title = document.createElement('legend');
    title.textContent = `${account.name} (${account.id})`; box.append(title);
    for (const [key, caption] of capabilities) {
      const label = document.createElement('label'), input = document.createElement('input');
      input.type = 'checkbox'; input.checked = policy[account.id]?.[key] === true;
      input.setAttribute('aria-label', `${caption} — ${title.textContent}`);
      label.append(input, ` ${caption}`); box.append(label); inputs.push({ id: account.id, key, input });
    }
    list.append(box);
  }
  status.textContent = connected ? 'Native host connected.' : 'Native host disconnected. Run setup and registration first, then reconnect.';
  selectAll.disabled = inputs.length === 0;
  save.disabled = false;
}
save.addEventListener('click', async event => {
  if (!event.isTrusted) return;
  save.disabled = true; connect.disabled = true;
  try {
    const policy = Object.create(null);
    for (const { id, key, input } of inputs) if (input.checked) (policy[id] ??= {})[key] = true;
    await rpc({ type: 'configure', policy }); status.textContent = 'Permissions saved.';
  } catch { status.textContent = 'Could not save permissions.'; }
  finally { save.disabled = false; connect.disabled = false; }
});
connect.addEventListener('click', async event => {
  if (!event.isTrusted) return;
  try { await rpc({ type: 'connect' }); status.textContent = 'Connection requested. Check via CLI status or reopen settings.'; }
  catch { status.textContent = 'Could not request connection.'; }
});
load().catch(() => { status.textContent = 'Settings unavailable; permissions were not changed.'; });
