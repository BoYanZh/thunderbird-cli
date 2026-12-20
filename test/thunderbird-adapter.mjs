// Only the Thunderbird platform is substituted. Application modules are never mocked.
export function thunderbird() {
  let stored = {};
  const replies = new Map();
  let nativeListener, uiListener;
  const nativeLists = new Map();
  let listId = 0;
  const event = callback => ({ addListener: fn => callback(fn) });
  const delivered = [], drafts = [];
  const mail = { id: 7, subject: 'Synthetic subject', author: 'sender@example.invalid', recipients: ['reader@example.invalid'], date: new Date('2026-01-01'), read: false, folder: { id: 'inbox-a', accountId: 'a' } };
  const accounts = [ { id: 'a', name: 'Synthetic A', identities: [{ id: 'identity-a', email: 'reader@example.invalid' }], folders: [{ id: 'inbox-a', accountId: 'a', name: 'Inbox', subFolders: [] }] }, { id: 'b', name: 'Synthetic B', identities: [{ id: 'identity-b', email: 'other@example.invalid' }], folders: [] } ];
  let composeId = 0, beforeSend = async () => ({}), removed = () => {};
  const compositions = new Map();
  const api = {
    runtime: {
      id: 'tb@local.invalid', getURL: path => `moz-extension://synthetic/${path}`,
      getManifest: () => ({ version: '1.2.0' }), getBrowserInfo: async () => ({ version: '153.0' }),
      connectNative: () => ({ onMessage: event(fn => { nativeListener = fn; }), onDisconnect: event(() => {}), postMessage: value => { replies.get(value.id)?.(value); } }),
      onMessage: event(fn => { uiListener = fn; })
    },
    storage: { local: {
      get: async key => ({ [key]: structuredClone(stored[key]) }),
      set: async values => { stored = { ...stored, ...structuredClone(values) }; }
    } },
    accounts: { list: async () => structuredClone(accounts), get: async id => structuredClone(accounts.find(a => a.id === id)) },
    folders: {
      get: async id => {
        if (id === 'inbox-a') return structuredClone(mail.folder);
        if (id === 'drafts-a' || id === 'drafts-b') return { id, accountId: id.at(-1), specialUse: ['drafts'], isVirtual: false, isRoot: false };
        if (id === 'virtual-a') return { id, accountId: 'a', specialUse: ['drafts'], isVirtual: true };
        throw new Error('Folder not found');
      },
      getFolderCapabilities: async () => ({ canAddMessages: true })
    },
    messages: {
      import: async (file, destination) => {
        const id = 21 + drafts.length;
        drafts.push({ text: await file.text(), folder: structuredClone(destination) });
        return { id, folder: structuredClone(destination) };
      },
      get: async id => { if (id !== 7) throw new Error(); return structuredClone(mail); },
      getFull: async () => ({ parts: [{ contentType: 'text/plain', body: 'Synthetic body' }] }),
      query: async query => {
        const page = { id: null, messages: query.folderId === mail.folder.id ? [structuredClone(mail)] : [] };
        if (!query.returnMessageListId) return page;
        const id = `list-${++listId}`;
        nativeLists.set(id, page);
        return id;
      },
      list: async () => ({ id: null, messages: [structuredClone(mail)] }),
      continueList: async id => {
        const page = nativeLists.get(id);
        if (!page) throw new Error('List not found');
        nativeLists.delete(id);
        return page;
      },
      abortList: async () => {}
    },
    compose: {
      beginNew: async details => { const id = ++composeId; compositions.set(id, structuredClone(details)); return { id }; },
      getComposeDetails: async id => structuredClone(compositions.get(id)),
      listAttachments: async () => [],
      onBeforeSend: event(fn => { beforeSend = fn; }),
      sendMessage: async id => {
        if ((await beforeSend({ id }, structuredClone(compositions.get(id))))?.cancel) throw new Error('Cancelled');
        delivered.push(structuredClone(compositions.get(id))); return { mode: 'sendNow' };
      },
      saveMessage: async id => { drafts.push(structuredClone(compositions.get(id))); return { messages: [{ id: 21 }] }; }
    },
    tabs: { onRemoved: event(fn => { removed = fn; }), remove: async id => { compositions.delete(id); removed(id); }, create: async () => ({ id: 99 }) }
  };
  let counter = 0;
  return { api, delivered, drafts, compositions,
    async request(operation, params = {}) {
      const id = `request-${++counter}`;
      return new Promise(resolve => { replies.set(id, value => { replies.delete(id); resolve(value); }); nativeListener({ id, operation, params }); });
    },
    ui(message, url = api.runtime.getURL('review/review.html')) {
      return uiListener(message, { id: api.runtime.id, url, frameId: 0 });
    }
  };
}
export const policy = { a: { read: true, draft: true, send: true } };
export const outgoing = { accountId: 'a', identityId: 'identity-a', to: ['recipient@example.invalid'], cc: [], bcc: [], subject: 'Synthetic outbound', body: 'Approved synthetic content' };
