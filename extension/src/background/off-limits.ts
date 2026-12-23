// Documents no agent gets in a tab it drives: files of this computer, and this extension's own pages,
// where script has the extension's rights and the buttons are the person's (give a Space back,
// turn updates off). Other extensions' pages are left to Chrome, which refuses to debug them; a
// PDF is shown in one.
import { isExtensionUrl, isLocalUrl } from '../../../shared/local-url.ts';

export const isOwnPageUrl = (url: unknown): boolean => isExtensionUrl(url, chrome.runtime.id);
export const isOffLimits = (url: unknown): boolean => isLocalUrl(url) || isOwnPageUrl(url);
