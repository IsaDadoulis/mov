/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// This file contains branding-specific prefs.

pref("startup.homepage_override_url", "https://movbrowser.com/whats-new");
pref("startup.homepage_welcome_url", "https://movbrowser.com/welcome");
pref("startup.homepage_welcome_url.additional", "");

// Support and Feedback URLs routed to your brand
pref("app.support.baseURL", "https://movbrowser.com/support/");
pref("app.feedback.baseURL", "https://movbrowser.com/support/");

// Disable Mozilla Sync / FxA in Settings
pref("identity.fxaccounts.enabled", false);

// Disable Mozilla telemetry
pref("datareporting.healthreport.uploadEnabled", false);
pref("toolkit.telemetry.unified", false);
pref("toolkit.telemetry.enabled", false);

// Update intervals & manual fallbacks
pref("app.update.interval", 86400);
pref("app.update.promptWaitTime", 86400);
pref("app.update.url.manual", "https://movbrowser.com/download");
pref("app.update.url.details", "https://movbrowser.com/whats-new");
pref("app.update.checkInstallTime.days", 2);
pref("app.update.badgeWaitTime", 0);

// Number of usages of the web console before paste is enabled
pref("devtools.selfxss.count", 5);

// Neutralize search partner tags
pref("browser.search.param.ms-firefox-b", "");
pref("browser.search.param.ms-firefox-b-e", "");
pref("browser.search.param.ms-firefox-b-d", "");
pref("browser.search.param.general", "");

// ── Kırmızı Browser ──
// Turkish from the first start, whatever language Windows has.
pref("intl.locale.requested", "tr");
// Mov's welcome and What's New pages are about Mov.
pref("startup.homepage_override_url", "");
pref("startup.homepage_welcome_url", "");
