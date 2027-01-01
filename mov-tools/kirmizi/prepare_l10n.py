#!/usr/bin/env python3
# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at http://mozilla.org/MPL/2.0/.
"""Make the Turkish language folder that Kırmızı Browser is built with.

Takes Mozilla's Turkish translation (github.com/mozilla-l10n/firefox-l10n, at
the revision in browser/locales/l10n-changesets.json), replaces the Firefox
names the same way Mov does in English, and adds Mov's own texts.

    python3 mov-tools/kirmizi/prepare_l10n.py <firefox-l10n folder> <new folder>

Build with --with-l10n-base=<new folder>.
"""

import re
import shutil
import sys
from pathlib import Path

NAME = "Kırmızı"

# file -> {id: whole new entry}. The ids are the ones Mov changed in English.
ENTRIES = {
    "browser/browser/appExtensionFields.ftl": {
        "extension-firefox-alpenglow-name": "extension-firefox-alpenglow-name = Alpenglow",
    },
    "browser/browser/newtab/onboarding.ftl": {
        "mr2022-onboarding-gratitude-subtitle":
            "mr2022-onboarding-gratitude-subtitle = { -brand-short-name } tarayıcısını kullandığınız için teşekkür ederiz.",
        "onboarding-gratitude-security-and-privacy-subtitle":
            "onboarding-gratitude-security-and-privacy-subtitle = { -brand-short-name } tarayıcısını kullandığınız için teşekkür ederiz.",
    },
    "browser/browser/preferences/preferences.ftl": {
        "account-sync-section": "account-sync-section =\n    .heading = Genel",
        "pane-account-sync-title2": "pane-account-sync-title2 = Genel\n    .title = Genel",
    },
    "browser/browser/profile/default-bookmarks.ftl": {
        "default-bookmarks-firefox-heading": "default-bookmarks-firefox-heading = { -brand-short-name }",
    },
    "toolkit/toolkit/about/aboutSupport.ftl": {
        "app-basics-key-mozilla": "app-basics-key-mozilla = Sistem Konum Hizmeti anahtarı",
    },
    "toolkit/toolkit/neterror/certError.ftl": {
        "cert-error-mitm-mozilla":
            "cert-error-mitm-mozilla = { -brand-short-name }, kâr amacı gütmeyen Mozilla’nın yönettiği açık sertifika "
            "makamı (CA) deposunu kullanır. CA deposu, sertifika makamlarının kullanıcı güvenliğini sağlamak için en iyi "
            "uygulamaları izleyip izlemediğini kontrol eder.",
    },
    "security/manager/chrome/pipnss/pipnss.properties": {
        "certErrorMitM2":
            "certErrorMitM2 = %S, kâr amacı gütmeyen Mozilla’nın yönettiği açık sertifika makamı (CA) deposunu kullanır. "
            "CA deposu, sertifika makamlarının kullanıcı güvenliğini sağlamak için en iyi uygulamaları izleyip "
            "izlemediğini kontrol eder.",
    },
}

# (file, old, new): simple replacements; "old" has to be there.
REPLACE = [
    ("browser/chrome/overrides/appstrings.properties", "Firefox", NAME),
    ("dom/chrome/appstrings.properties", "Firefox", NAME),
    ("browser/browser/preferences/preferences.ftl", "Masaüstü Firefox uzantıları", f"Masaüstü {NAME} uzantıları"),
    ("browser/browser/policies/policies-descriptions.ftl", "Firefox Screenshots özelliğini", "Ekran görüntüsü özelliğini"),
    ("toolkit/toolkit/about/aboutAddons.ftl", "addons.mozilla.org’da ara", "Eklenti ara"),
    ("toolkit/toolkit/about/aboutAddons.ftl",
     "Firefox yalnızca güvenlik ve performans standartlarını karşılayan uzantıları önerir",
     "Bu uzantı güvenlik ve performans standartlarını karşılıyor"),
    ("toolkit/toolkit/branding/brandings.ftl", "-brand-name = Firefox", f"-brand-name = {NAME}"),
]

# Mov's own texts (browser/locales/en-US), appended or as new files.
ADD = {
    "browser/browser/aboutDialog.ftl": """
# Mov's own About texts.
mov-about-made-by = { -brand-short-name }, <label data-l10n-name="mov-site-link">{ -vendor-short-name }</label> tarafından geliştirilen bağımsız bir tarayıcıdır. Firefox’u temel alır; Mozilla ile bir bağlantısı yoktur. İçindeki yapay zekâ Bilge ile geliştirilmiştir (bilge.gov.tr/license); TÜBİTAK’ın bir ürünü değildir ve TÜBİTAK tarafından onaylanmamıştır.
mov-about-help = Yardım etmek ister misiniz? <label data-l10n-name="mov-support-link">{ -brand-short-name } projesini destekleyin</label> veya <label data-l10n-name="mov-source-link">kaynak kodunu görün</label>.
""",
    "browser/browser/preferences/preferences.ftl": """
# Mov: the switch for ad and tracker blocking
mov-blocking-ads-trackers-label =
    .label = Reklamları ve takipçileri engelle
""",
    "browser/browser/sidebar.ftl": """
sidebar-menu-pouli-label =
    .label = Kırmızı Kuş
# Mov: Downloads as a sidebar tool.
sidebar-menu-mov-downloads =
    .label = İndirilenler
sidebar-menu-mov-downloads-label =
    .label = İndirilenler
""",
}

POULI_FTL = """# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at http://mozilla.org/MPL/2.0/.

pane-pouli-title = Kırmızı Kuş
    .title = Kırmızı Kuş

pane-pouli =
    .heading = Kırmızı Kuş
    .description = Yapay zekâ asistanınız. Bu bilgisayarda çalışır; yazdıklarınız bilgisayarınızdan çıkmaz.

pouli-answers-group =
    .label = Yanıtlar
pouli-mode =
    .label = Kip
    .description = Kırmızı Kuş’un nasıl yanıt vereceğini seçin.
pouli-mode-fast =
    .label = Sohbet
pouli-mode-deep =
    .label = Derin
pouli-mode-extended =
    .label = Geniş
pouli-vision =
    .label = Resimleri anlama
    .description = Resimlere, ekran görüntülerine ve açık sayfaya bakabilir.

pouli-internet-group =
    .label = İnternet
    .description = Kırmızı Kuş çevrimdışı çalışır.
pouli-internet-choice =
    .label = “Kimdir” veya “nedir” diye sorduğunuzda
pouli-internet-offline =
    .label = Çevrimdışı kal
    .description = Hiçbir şey gönderilmez.
pouli-internet-wikipedia =
    .label = Önce Vikipedi’ye bak (çevrimiçi)
    .description = Yalnızca ad wikipedia.org adresine gönderilir.

pouli-voice-group =
    .label = Ses
pouli-voice-language =
    .label = Dikte dili
    .description = Konuştuğunuz dili seçin.
pouli-voice-language-en =
    .label = English
pouli-voice-language-tr =
    .label = Türkçe
pouli-voice-language-ar =
    .label = العربية
pouli-voice-language-el =
    .label = Ελληνικά
pouli-voice-auto-send =
    .label = Eller serbest dikte
    .description = Durduğunuzda dinlemeyi bitirir ve söylediğinizi gönderir.
pouli-voice-sounds =
    .label = Sesli uyarılar
    .description = Dinleme başladığında ve metin hazır olduğunda kısa sesler.
pouli-talk-group =
    .label = Sesli okuma
    .description = Yanıtları bu bilgisayarda üretilen doğal bir sesle okur.
pouli-talk-voice =
    .label = Ses
pouli-talk-speed =
    .label = Konuşma hızı
pouli-talk-speed-slow =
    .label = Yavaş
pouli-talk-speed-normal =
    .label = Normal
pouli-talk-speed-fast =
    .label = Hızlı
pouli-talk-speed-faster =
    .label = Çok hızlı
pouli-talk-sample =
    .label = Örnek dinle

pouli-memory-group =
    .label = Bellek
pouli-memory-enabled =
    .label = İstediğim şeyleri hatırlasın
    .description = Anılar bu profilde, bu bilgisayarda kalır.
pouli-memory-private =
    .label = Gizli pencerelerde anı kaydetmeye izin ver
pouli-memory-manage =
    .label = Kırmızı Kuş’un hatırladıklarını gör ve düzenle

pouli-engine-group =
    .label = Yapay zekâ
# $gpu (string) - graphics card name and memory
pouli-engine-ready =
    .label = Hazır
    .description = Bu bilgisayarda, { $gpu } üzerinde çalışıyor.
pouli-engine-ready-cpu =
    .label = Hazır
    .description = Bu bilgisayarın işlemcisinde çalışıyor (desteklenen bir ekran kartı bulunamadı).
pouli-engine-idle =
    .label = Yüklü değil
    .description = Model, paneli açtığınızda yüklenir; birkaç dakika kullanılmazsa belleği boşaltmak için kapanır.
"""

# { -brand-short-name }’u … : the endings fit "Firefox"; "Kırmızı" ends in ı.
ENDINGS = {
    **dict.fromkeys(("u", "ü", "i", "ı", "yu", "yi", "yü"), "yı"),
    **dict.fromkeys(("un", "ün", "in", "nun", "nin"), "nın"),
    **dict.fromkeys(("a", "e", "ya", "ye"), "ya"),
    **dict.fromkeys(("de", "da", "te", "ta"), "da"),
    **dict.fromkeys(("den", "dan", "ten", "tan"), "dan"),
}


def set_entry(text, key, new):
    pattern = re.compile(rf"(?m)^{re.escape(key)}[ \t]*=.*(?:\n[ \t]+\S.*)*")
    if len(pattern.findall(text)) != 1:
        raise SystemExit(f"{key}: expected once")
    return pattern.sub(lambda _m: new, text)


def main():
    if len(sys.argv) != 3:
        raise SystemExit(__doc__)
    source, out = Path(sys.argv[1]) / "tr", Path(sys.argv[2]) / "tr"
    if not (source / "browser").is_dir():
        raise SystemExit(f"{source} isn't Mozilla's Turkish translation")
    if out.exists():
        shutil.rmtree(out)
    for part in ("browser", "devtools", "dom", "extensions", "netwerk", "security", "toolkit"):
        shutil.copytree(source / part, out / part)
    shutil.rmtree(out / "browser/branding")  # the names come from browser/branding/kirmizi

    def edit(name, change):
        path = out / name
        path.write_text(change(path.read_text(encoding="utf-8")), encoding="utf-8", newline="\n")

    for name, entries in ENTRIES.items():
        for key, new in entries.items():
            edit(name, lambda text, key=key, new=new: set_entry(text, key, new))
    for name, old, new in REPLACE:
        if old not in (out / name).read_text(encoding="utf-8"):
            raise SystemExit(f"{name}: '{old}' not found")
        edit(name, lambda text, old=old, new=new: "\n".join(
            line if line.startswith("#") else line.replace(old, new) for line in text.split("\n")))
    for name, text in ADD.items():
        edit(name, lambda before, text=text: before.rstrip("\n") + "\n" + text)
    (out / "browser/browser/preferences/pouli.ftl").write_text(POULI_FTL, encoding="utf-8", newline="\n")

    endings = re.compile(r"(-brand-(?:short|shorter|product)-name \})([’'])(\w+)")
    count = 0
    for path in out.rglob("*.ftl"):
        text = path.read_text(encoding="utf-8")
        new, n = endings.subn(lambda m: m[1] + m[2] + ENDINGS.get(m[3], m[3]), text)
        if n:
            count += n
            path.write_text(new, encoding="utf-8", newline="\n")
    print(f"Turkish files are in {out} ({count} word endings fitted to {NAME})")


if __name__ == "__main__":
    main()
