/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this file,
 * You can obtain one at http://mozilla.org/MPL/2.0/. */

// Mov: the "Pouli Mou" page in Settings (about:preferences#pouli).
// Registered as the "pouli" pane in browser/components/preferences/preferences.js;
// strings in browser/locales/en-US/browser/preferences/pouli.ftl.
// Every control is a plain pref the Pouli panel already reads, so the two
// stay in step (the panel watches these prefs too).

import { Preferences } from "chrome://global/content/preferences/Preferences.mjs";
import { SettingGroupManager } from "chrome://browser/content/preferences/config/SettingGroupManager.mjs";

const MEMORY_PAGE_URL = "chrome://browser/content/pouli/memory.html";

/** Is dictation (Whisper) installed in this copy of Mov? */
function voiceInstalled() {
  try {
    const { PouliVoice } = ChromeUtils.importESModule("resource:///modules/PouliVoice.sys.mjs");
    return PouliVoice.isInstalled();
  } catch (e) {
    return false;
  }
}

Preferences.addAll([
  { id: "browser.pouli.mode", type: "string" },
  { id: "browser.pouli.vision.enabled", type: "bool" },
  { id: "browser.pouli.lookup.wikipedia", type: "bool" },
  { id: "browser.pouli.voice.language", type: "string" },
  { id: "browser.pouli.voice.sounds", type: "bool" },
  { id: "browser.pouli.voice.autoSend", type: "bool" },
  { id: "browser.pouli.memory.enabled", type: "bool" },
  { id: "browser.pouli.memory.allowPrivateSaves", type: "bool" },
]);

Preferences.addSetting({ id: "pouliMode", pref: "browser.pouli.mode" });
Preferences.addSetting({ id: "pouliVision", pref: "browser.pouli.vision.enabled" });
Preferences.addSetting({ id: "pouliLookup", pref: "browser.pouli.lookup.wikipedia" });
Preferences.addSetting({
  id: "pouliVoiceLanguage",
  pref: "browser.pouli.voice.language",
  visible: () => voiceInstalled(),
});
Preferences.addSetting({
  id: "pouliVoiceSounds",
  pref: "browser.pouli.voice.sounds",
  visible: () => voiceInstalled(),
});
Preferences.addSetting({
  id: "pouliVoiceAutoSend",
  pref: "browser.pouli.voice.autoSend",
  visible: () => voiceInstalled(),
});
Preferences.addSetting({ id: "pouliMemoryEnabled", pref: "browser.pouli.memory.enabled" });

// Engine status: read from the running engine; refreshed while the page is open.
Preferences.addSetting({
  id: "pouliEngine",
  setup(emitChange) {
    const timer = setInterval(emitChange, 3000);
    return () => clearInterval(timer);
  },
  getControlConfig(config) {
    let info = { running: false, gpuName: "", gpuMiB: 0 };
    try {
      const { PouliNative } = ChromeUtils.importESModule("resource:///modules/PouliNative.sys.mjs");
      info = PouliNative.engineInfo;
    } catch (e) {}
    const gpu = info.gpuName
      ? `${info.gpuName} · ${Math.round(info.gpuMiB / 1024)} GB`
      : "";
    if (info.running) {
      config.l10nId = gpu ? "pouli-engine-ready" : "pouli-engine-ready-cpu";
    } else {
      config.l10nId = "pouli-engine-idle";
    }
    config.l10nArgs = { gpu };
    config.iconSrc = info.running
      ? "chrome://global/skin/icons/check.svg"
      : "chrome://global/skin/icons/info.svg";
    return config;
  },
});
Preferences.addSetting({
  id: "pouliMemoryPrivate",
  pref: "browser.pouli.memory.allowPrivateSaves",
  deps: ["pouliMemoryEnabled"],
  disabled: ({ pouliMemoryEnabled }) => !pouliMemoryEnabled.value,
});
Preferences.addSetting({
  id: "pouliMemoryManage",
  onUserClick: () => {
    const win = window.browsingContext.topChromeWindow;
    win.openTrustedLinkIn(MEMORY_PAGE_URL, "tab");
  },
});

SettingGroupManager.registerGroups({
  pouliAnswers: {
    l10nId: "pouli-answers-group",
    headingLevel: 2,
    items: [
      {
        id: "pouliMode",
        l10nId: "pouli-mode",
        control: "moz-select",
        options: [
          { value: "fast", l10nId: "pouli-mode-fast" },
          { value: "deep", l10nId: "pouli-mode-deep" },
          { value: "extended", l10nId: "pouli-mode-extended" },
        ],
      },
      {
        id: "pouliVision",
        l10nId: "pouli-vision",
        control: "moz-toggle",
      },
    ],
  },
  pouliInternet: {
    l10nId: "pouli-internet-group",
    headingLevel: 2,
    items: [
      {
        id: "pouliLookup",
        control: "moz-radio-group",
        l10nId: "pouli-internet-choice",
        options: [
          { l10nId: "pouli-internet-offline", control: "moz-radio", value: false },
          { l10nId: "pouli-internet-wikipedia", control: "moz-radio", value: true },
        ],
      },
    ],
  },
  pouliVoice: {
    l10nId: "pouli-voice-group",
    headingLevel: 2,
    items: [
      {
        id: "pouliVoiceLanguage",
        l10nId: "pouli-voice-language",
        control: "moz-select",
        options: [
          { value: "auto", l10nId: "pouli-voice-language-auto" },
          { value: "en", l10nId: "pouli-voice-language-en" },
          { value: "tr", l10nId: "pouli-voice-language-tr" },
          { value: "ar", l10nId: "pouli-voice-language-ar" },
          { value: "el", l10nId: "pouli-voice-language-el" },
        ],
      },
      {
        id: "pouliVoiceAutoSend",
        l10nId: "pouli-voice-auto-send",
        control: "moz-toggle",
      },
      {
        id: "pouliVoiceSounds",
        l10nId: "pouli-voice-sounds",
        control: "moz-toggle",
      },
    ],
  },
  pouliEngine: {
    l10nId: "pouli-engine-group",
    headingLevel: 2,
    items: [
      {
        id: "pouliEngine",
        l10nId: "pouli-engine-idle",
        control: "moz-box-item",
      },
    ],
  },
  pouliMemory: {
    l10nId: "pouli-memory-group",
    headingLevel: 2,
    items: [
      {
        id: "pouliMemoryEnabled",
        l10nId: "pouli-memory-enabled",
        control: "moz-toggle",
      },
      {
        id: "pouliMemoryPrivate",
        l10nId: "pouli-memory-private",
      },
      {
        id: "pouliMemoryManage",
        l10nId: "pouli-memory-manage",
        control: "moz-box-button",
      },
    ],
  },
});
