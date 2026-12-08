// teacode's autoconsent entry point. scripts/update-autoconsent.ts copies this
// file into the unpacked npm package (as standalone/teacode.ts, next to the
// stock standalone/content.ts) and bundles it into autoconsent.js.
//
// It differs from the stock standalone bundle in one way that matters: it only
// ever opts out. The stock bundle runs the heuristic in 'tier2' mode, which
// clicks "Accept" on a banner that has no reject, acknowledge or settings
// button. Here the heuristic runs in 'reject' mode, and autoAction is 'optOut'.
// Logging is off, because teacode forwards page console output to agents.
import AutoConsent from '../lib/web';
import { filterCompactRules, type IndexedCMPRuleset } from '../lib/encoding';
import type { ContentScriptMessage } from '../lib/messages';
import type { Config } from '../lib/types';
// Inlined as a string and JSON.parse'd: V8 parses that much faster than the
// same data as a ~700 KB object literal, and this runs in every frame.
import compactRulesText from '../rules/compact-rules.json' with { type: 'text' };

type ConsentStatus = { cmp?: string; state: string; optedOut?: boolean };

declare global {
    interface Window {
        __tcConsent?: ConsentStatus;
    }
}

(() => {
    // about:blank, srcdoc and data: frames never hold a consent popup.
    if (location.protocol !== 'http:' && location.protocol !== 'https:') return;
    if (window.__tcConsent) return;

    const mainFrame = window.top === window;
    const config: Partial<Config> = {
        enabled: true,
        autoAction: 'optOut',
        isMainWorld: true,
        enableHeuristicDetection: true,
        heuristicMode: 'reject',
        enablePopupMutationObserver: false,
        logs: {
            lifecycle: false,
            rulesteps: false,
            detectionsteps: false,
            evals: false,
            errors: false,
            messages: false,
            waits: false,
        },
    };
    const rules = {
        autoconsent: [],
        compact: filterCompactRules(JSON.parse(compactRulesText) as IndexedCMPRuleset, {
            url: location.href,
            mainFrame,
        }),
    };

    // A short status for the agent tools (`exec "window.__tcConsent"`).
    const status: ConsentStatus = { state: 'started' };
    window.__tcConsent = status;
    const sendMessage = async (message: ContentScriptMessage) => {
        switch (message.type) {
            case 'cmpDetected':
                status.cmp = message.cmp;
                status.state = 'detected';
                break;
            case 'popupFound':
                status.cmp = message.cmp;
                status.state = 'popup';
                break;
            case 'optOutResult':
                status.optedOut = message.result;
                break;
            case 'autoconsentDone':
                status.state = 'done';
                status.cmp = message.cmp;
                break;
            case 'autoconsentError':
                status.state = 'error';
                break;
        }
    };
    // No receive hook is exposed (unlike the stock bundle), so a page can't
    // send this instance an 'optIn' message.
    new AutoConsent(sendMessage, config, rules);
})();
