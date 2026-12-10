const status = document.querySelector('#status'), requests = document.querySelector('#requests');
const refresh = document.querySelector('#refresh');
let busy = false;
async function rpc(message) {
  const result = await messenger.runtime.sendMessage(message);
  if (!result?.ok) throw new Error(result?.code || 'UNAVAILABLE');
  return result.data;
}
async function perform(action) {
  if (busy) return;
  busy = true; refresh.disabled = true;
  try { await action(); }
  catch (error) { status.textContent = `Operation not confirmed (${error.message}). Query request status before retrying.`; }
  finally { busy = false; refresh.disabled = false; }
}
function field(list, title, value) {
  const term = document.createElement('dt'), description = document.createElement('dd');
  term.textContent = title; description.textContent = value; list.append(term, description);
}
async function load(note = '') {
  requests.replaceChildren();
  const items = await rpc({ type: 'pending' });
  status.textContent = `${note}${items.length ? `${items.length} pending.` : 'No pending requests.'}`;
  for (const { message, from, requestId, digest, revoked } of items) {
    const section = document.createElement('section'), heading = document.createElement('h2'), details = document.createElement('dl');
    heading.textContent = requestId;
    if (revoked) field(details, 'Status', 'Account permission revoked; this request can only be rejected.');
    else {
      for (const [name, value] of [['Account', message.accountId], ['From', from], ['Identity', message.identityId],
        ['To', message.to.join('\n')], ['Cc', message.cc.join('\n')], ['Bcc', message.bcc.join('\n')], ['Subject', message.subject]]) field(details, name, value);
    }
    section.append(heading, details);
    if (!revoked) { const body = document.createElement('pre'); body.textContent = message.body; section.append(body); }
    for (const [type, caption] of (revoked ? [['reject', 'Reject']] : [['reject', 'Reject'], ['approve', 'Approve and send now']])) {
      const button = document.createElement('button'); button.textContent = caption;
      button.addEventListener('click', event => {
        if (!event.isTrusted || busy) return;
        if (type === 'approve' && !window.confirm(`Send request ${requestId} now? Confirm you reviewed the sender, all recipients, subject and entire body.`)) return;
        perform(async () => {
          requests.replaceChildren();
          const result = await rpc({ type, requestId, digest });
          await load(`${requestId}: ${result.state}. `);
        });
      });
      section.append(button);
    }
    requests.append(section);
  }
}
refresh.addEventListener('click', () => perform(() => load()));
perform(() => load());
