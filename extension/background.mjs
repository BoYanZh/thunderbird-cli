import { startExtension } from './app.mjs';

await startExtension(messenger);
messenger.browserAction.onClicked.addListener(() => messenger.tabs.create({ url: messenger.runtime.getURL('review/review.html') }));
