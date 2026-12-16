# SkyDiveLite

**SkyDiveLite** is a voice-controlled browser companion that lets you navigate Chrome, control media, and interact with web apps hands-free using natural speech.

Instead of clicking through menus or juggling tabs, just say what you want to do—and watch it happen on screen.

---

## What You Can Do

- **Browse Hands-Free:** Open websites, switch between tabs, scroll pages, and search across your favorite sites using everyday voice commands.
- **Control Videos & Media:** Play, pause, skip forward or back, toggle fullscreen or captions, and change playback speed or video resolution in a single request.
- **Interact With Web Apps:** Click buttons, fill in search bars, type into fields, and work across interactive web apps like spreadsheets and dashboards.
- **Conversational Flow:** Give follow-up instructions naturally, undo your last step if you change your mind, or let it rest quietly when you're not speaking.

---

## Things to Try & Experiment With

Once you have SkyDiveLite running in Chrome, open a few tabs and test how it handles different everyday tasks:

- *"Open YouTube, search for indie game dev, and play the third video."*
- *"Increase the video quality to 1080p and set the speed to 1.5x."*
- *"Find the search bar on this page and look up Bengaluru."*
- *"Open a blank spreadsheet and add three headers: Customer Name, Customer ID, and Status."*
- *"Undo that last change and switch back to my previous tab."*

---

## Setup & Launch

To run Chrome without the `"started debugging this browser"` infobar during CDP-assisted actions (such as screenshots or accessibility tree inspection), launch your `AgentDev` profile using `--silent-debugger-extension-api`:

```powershell
.\scripts\launch_agent_chrome.ps1
```

Or double-click / run `scripts\launch_agent_chrome.bat`.

---

## Built for Experimentation

SkyDiveLite is an experimental project designed to explore natural, voice-first browsing. Try it on your favorite websites, push it with multi-step requests, and see how far you can take hands-free web control.
