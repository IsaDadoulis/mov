# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at http://mozilla.org/MPL/2.0/.

## Mov: the Pouli Mou page in Settings (browser/components/pouli/ui/pouli-settings.mjs).
## "Pouli Mou" is the assistant's name and is not translated.

pane-pouli-title = Pouli Mou
    .title = Pouli Mou

pane-pouli =
    .heading = Pouli Mou
    .description = Your AI assistant. It runs on this computer, and nothing you type leaves it unless you turn on Wikipedia.

pouli-answers-group =
    .label = Answers

pouli-mode =
    .label = Mode
    .description = Fast for everyday questions, Deep for maths and code, Extended for the most knowledge (slower on small graphics cards). You can also switch in the Pouli panel.

pouli-mode-fast =
    .label = Fast
pouli-mode-deep =
    .label = Deep
pouli-mode-extended =
    .label = Extended

pouli-vision =
    .label = Image understanding
    .description = Lets Pouli look at pictures, screenshots and the current page.

pouli-internet-group =
    .label = Internet
    .description = Pouli works offline. Wikipedia is the only exception, and only if you allow it.

pouli-internet-choice =
    .label = When you ask “who is …” or “what is …”

pouli-internet-offline =
    .label = Stay offline
    .description = Nothing is ever sent. Answers come from Pouli’s own knowledge, which can be wrong about people, places and dates.

pouli-internet-wikipedia =
    .label = Check Wikipedia first (online)
    .description = Only the name (for example “George Washington”) is sent to wikipedia.org. Your chats, pages and files stay on this computer.

pouli-voice-group =
    .label = Voice

pouli-voice-language =
    .label = Dictation language
    .description = Choosing your language is more reliable than Auto, especially with an accent.

pouli-voice-language-auto =
    .label = Auto
pouli-voice-language-en =
    .label = English
pouli-voice-language-tr =
    .label = Türkçe
pouli-voice-language-ar =
    .label = العربية
pouli-voice-language-el =
    .label = Ελληνικά

pouli-voice-auto-send =
    .label = Hands-free dictation
    .description = Stops listening when you pause and sends what you said. Type or click in the box within a moment to edit it first.

pouli-voice-sounds =
    .label = Sound cues
    .description = Short tones when listening starts and when the text is ready.

pouli-talk-group =
    .label = Pouli Talk
    .description = Pouli Mou reads answers aloud in a natural voice, made on this computer. Speaks English, Turkish, Arabic and Greek.

pouli-talk-voice =
    .label = Voice

pouli-talk-speed =
    .label = Speaking speed

pouli-talk-speed-slow =
    .label = Slower
pouli-talk-speed-normal =
    .label = Normal
pouli-talk-speed-fast =
    .label = Faster
pouli-talk-speed-faster =
    .label = Fastest

pouli-talk-sample =
    .label = Play a sample

pouli-memory-group =
    .label = Memory

pouli-memory-enabled =
    .label = Let Pouli remember things you ask it to
    .description = Memories stay in this profile, on this computer.

pouli-memory-private =
    .label = Allow saving memories in private windows

pouli-memory-manage =
    .label = See and edit what Pouli remembers

pouli-engine-group =
    .label = Engine

# $gpu (string) - graphics card name and memory, e.g. "NVIDIA GeForce RTX 3050 Laptop GPU · 4 GB"
pouli-engine-ready =
    .label = Ready
    .description = Running on this computer, on { $gpu }.

pouli-engine-ready-cpu =
    .label = Ready
    .description = Running on this computer’s processor (no supported graphics card found).

pouli-engine-idle =
    .label = Not loaded
    .description = Pouli loads its model when you open the panel, and unloads it after a few idle minutes to free memory.
