<p align="center"><img src="public/icons/icon-512.png" alt="Jarvis logo" width="180"></p>

# J.A.R.V.I.S. — Voice AI Assistant

A voice AI **agent** with a sci-fi "orbital command" dashboard. You speak, it understands, decides which **tools** it needs (live weather, Wikipedia, an exact calculator, world clocks, the browser, timers, memory), uses them, and talks back. It can chain several tools to finish one request.

The website is plain HTML, CSS and JavaScript. A small **Python Flask server** keeps the API keys secret in a `.env` file, so visitors never need a key of their own.

![Jarvis screenshot](screenshot.png)

---

## Features

| | |
|---|---|
| 🎙️ **Voice input** | Click the mic, press **Space**, or turn on **Wake** and just say *"Jarvis, …"* |
| 🧠 **AI brain** | Groq (free). If one model hits its free limit, Jarvis switches to the next one automatically (5 models) |
| 🔊 **Voice output** | ElevenLabs voice, or the free browser voice as a fallback |
| 🤖 **Real agent (tool calling)** | The AI picks from 9 tools using Groq function calling, reads the results, and can chain tools: *"Check the weather in Lahore and remind me in 10 minutes to pack an umbrella if it'll rain"* |
| 🌦️ **Live data tools** | Weather (Open-Meteo), Wikipedia facts, exact maths, world time. Free, no extra keys |
| 🖐️ **Browser actions** | Opens websites, Google searches, YouTube, timers and memory, all by voice |
| 💾 **Memory** | *"Remember that my exam is on Monday"* — used in every future answer |
| ⚡ **Instant commands** | Time, date, timers and "open YouTube" are answered without the AI, which saves free quota |
| 🔐 **Secure backend** | Keys live in `.env` on the server. Optional access code + per-visitor hourly limits protect your free quota |
| 💻 **Desktop mode** | On your own Windows laptop, Jarvis opens and closes apps, opens folders, controls volume and music, takes screenshots, locks the PC, checks the battery, and can shut down (only after you tap Confirm) |
| 📱 **Installable app (PWA)** | Install on a laptop or phone: own window, own icon, taskbar button, opens even offline. Free, no app store |
| 🖥️ **Orbital Command HUD** | Live dashboard: AI response-time graph, which AI models are online, words spoken, frame rate, memory, network, battery, activity trace, orbiting satellites with live labels |

---

## Project structure

```
jarvis/
├── app.py             Flask server: serves the website, talks to Groq + ElevenLabs
├── desktop.py         Desktop mode: the safe, fixed list of things Jarvis may do on your PC
├── desktop_apps.json  The apps Jarvis is allowed to open/close (edit it to add yours)
├── Start Jarvis.bat   Double-click to run Jarvis on your laptop in Desktop mode
├── requirements.txt   Python packages
├── .env.example       Template for your keys (safe to share)
├── .env               YOUR KEYS (you create this; never uploaded, see .gitignore)
├── .gitignore         Keeps .env and other private files off GitHub
├── README.md
├── screenshot.png
└── public/            The website
    ├── index.html     Layout: start screen, HUD panels, settings
    ├── manifest.json  App name, icons and colours (makes Jarvis installable)
    ├── sw.js          Service worker: opens fast and works offline (never stores AI requests)
    ├── icons/         App logo in every size (small sizes show just the J) + install screenshots
    ├── style.css      The sci-fi look + layout for laptop, desktop and phone
    └── script.js      Speech in/out, agent loop + tools, AI model fallback, commands, timers, memory, live HUD
```

---

## Run it on your laptop (with `.env`)

**You need:** Python 3.10 or newer ([python.org](https://www.python.org/downloads/), tick **"Add Python to PATH"** while installing) and Chrome or Edge.

1. Open the `jarvis` folder in **VS Code**, then open a terminal with **Terminal → New Terminal**.
2. Install the packages:
   ```
   pip install -r requirements.txt
   ```
3. Create your `.env`: copy `.env.example`, rename the copy to **`.env`** and put your keys in it:
   ```
   GROQ_API_KEY=gsk_your_real_key
   ELEVENLABS_API_KEY=sk_your_real_key
   ELEVENLABS_VOICE_ID=your_voice_id
   ACCESS_CODE=
   ```
   - Groq key: free at **https://console.groq.com/keys**
   - ElevenLabs is optional. Leave it empty to use the free browser voice.
4. Start the server:
   ```
   python app.py
   ```
5. Open **http://127.0.0.1:5000** in Chrome or Edge, click **Activate** and allow the microphone.

No keys need to be typed into the website: the server already has them.

> **No Python?** The website also works on its own. Open `public/index.html` with VS Code's **Live Server** extension and paste your Groq key into **Config** in the browser.

---

## Put it online for free (Vercel)

[Vercel](https://vercel.com) runs the Flask server for free (no card needed) and gives you a public HTTPS link. It finds `app.py` by itself and serves the `public/` folder.

1. Push the project to **GitHub** with git (the `.gitignore` keeps your `.env` out).
2. Sign in to **vercel.com** with GitHub, click **Add New → Project** and import the repository.
3. Before deploying, open **Environment Variables** and add the same keys as your `.env`: `GROQ_API_KEY`, `ELEVENLABS_API_KEY`, `ELEVENLABS_VOICE_ID`, plus `CHAT_LIMIT_PER_HOUR` and `TTS_LIMIT_PER_HOUR` (and an `ACCESS_CODE` if you want one).
4. Click **Deploy**. You get a link like `https://jarvis-1.vercel.app`.

**Updating:** every `git push` to GitHub redeploys automatically. If you change an environment variable, open **Deployments → ⋯ → Redeploy** so it takes effect.

**Check it:** open `https://your-link/api/status`. It should say `"groq": true`.

### Protecting your keys when the site is public
- **Set an `ACCESS_CODE`.** Without it, anyone with your link can use your Groq and ElevenLabs quota. With it, visitors must type the code in **Config** first. Give the code only to people you trust (teachers, interviewers).
- **Hourly limits per visitor:** `CHAT_LIMIT_PER_HOUR` (default 60) and `TTS_LIMIT_PER_HOUR` (default 40). Each tool step is one AI call, so a question that uses a tool costs about 2 calls.
- The server only allows the 5 Jarvis AI models, caps answer length and conversation size, and never sends the keys to the browser.
- Never paste a key into `script.js` or any other file that goes to GitHub.

---

## Desktop mode (control your Windows PC)

On your own laptop, Jarvis can control the computer, not just the browser.

**Start it:** double-click **`Start Jarvis.bat`**. A black window starts the server (keep it open; close it to stop Jarvis) and Jarvis opens in its own window. You can also install this local version as an app; it is called **Jarvis PC**.

| Say | What happens |
|---|---|
| "Open Notepad" / "Open VS Code" / "Open calc" | Opens the app (instantly, no AI needed) |
| "Close Notepad" | Closes it normally, so it can still ask to save |
| "Open my Downloads" | Opens the folder (downloads, documents, desktop, pictures, music, videos, screenshots) |
| "Volume up" / "Set volume to 40" / "Mute the laptop" | Changes the PC's sound |
| "Pause" / "Next song" | Controls music and videos |
| "Take a screenshot" | Saved in Pictures → Screenshots |
| "Lock the computer" | Locks Windows |
| "Battery" / "PC status" | Battery, memory, free disk space, time switched on |
| "Shut down the computer" / "Restart" | Shows a **Confirm** button; after you tap it, Windows waits 60 seconds |
| "Cancel shutdown" | Stops it |
| "Open calculator and set the volume to 30" | The AI chains desktop tools together |

**Your apps:** Jarvis can only open apps listed in **`desktop_apps.json`**. To add one, copy a line and change it, for example:
```json
"steam": { "open": "steam:", "close": "steam.exe" }
```
`open` can be a program (`notepad.exe`), a full path, or an app link (`spotify:`). `close` is the `.exe` name from Task Manager → Details. Save the file; no restart needed.

**Safety by design:**
- Desktop mode only switches on when Jarvis runs **on your Windows computer**. On Vercel and on Mac/Linux it is off, so visitors to your website can never touch your PC.
- The server only accepts desktop commands from the Jarvis page on the same computer. Other websites, and other devices on your Wi-Fi, are refused.
- The AI can only pick from a fixed list of actions and the apps you listed. Nothing it writes is ever run as a command.
- Shutdown and restart need a tap on **Confirm** and can be cancelled for 60 seconds.
- To switch Desktop mode off, add `DESKTOP_MODE=off` to `.env`.

**Start Jarvis with Windows (optional):** press **Win + R**, type `shell:startup`, press Enter, then right-click `Start Jarvis.bat` → **Show more options → Create shortcut** and move the shortcut into that folder.

---

## Install it as an app (free)

**Laptop (Windows, Chrome or Edge):** open your Jarvis link, then click the **install icon** at the right end of the address bar, or **Config → App → Install Jarvis as an app**. Jarvis gets its own window, a desktop/Start-menu icon, and can be pinned to the taskbar.

**Android:** open the link in Chrome → **⋮ → Add to Home screen → Install**.

**iPhone / iPad:** open the link in Safari → **Share → Add to Home Screen**.

**Android app file (.apk), free:** go to [pwabuilder.com](https://www.pwabuilder.com), enter your Jarvis link, choose **Package for stores → Android**, and download the package. Install the `.apk` on your phone or share it with friends. Keep the signing key from the download safe: you need it for future updates. To hide the browser bar inside the app, put the `assetlinks.json` from the download into `public/.well-known/`. Publishing on Google Play is optional and needs a paid developer account.

The app updates itself: every `git push` reaches installed copies the next time they open.

---

## Things to say

| Say | What happens |
|---|---|
| "What time is it?" / "What's the date?" | Instant answer |
| "What's the weather in Sukkur?" / "Will it rain tomorrow in Karachi?" | 🌦️ Weather tool (live data) |
| "Who was Alan Turing?" / "Explain the French Revolution" | 📖 Wikipedia tool, then a short spoken answer |
| "What's 17.5% of 2,340?" / "sqrt(144) + 3^4" / "sin 30 degrees" | 🧮 Calculator tool: exact, never guessed |
| "What time is it in London?" | 🕐 World-time tool |
| "Check the weather in Lahore and remind me in 10 minutes to pack an umbrella if it'll rain" | 🤖 Chains tools: weather → decides → timer |
| "Open YouTube" / "Open github.com" | Opens it in a new tab |
| "Play lo-fi study music on YouTube" | YouTube search for it |
| "Search for the speed of light" | Google search |
| "Set a timer for 25 minutes" / "Remind me in 10 minutes to drink water" | Countdown + alarm + spoken alert |
| "Remember that my maths exam is on 15 January" | Saved to long-term memory |
| "What do you remember?" | Lists saved facts |
| "Clear the chat" / "Forget everything" | Resets conversation / memory |
| "Mute" / "Unmute" | Text-only replies on/off |
| "Stop" (or **Esc**) | Interrupts Jarvis |
| Anything else | Answered by the AI ("Explain photosynthesis simply", "Quiz me on the periodic table") |

**Wake word:** click **Wake**, then say *"Jarvis, open YouTube"* hands-free.
**Your city:** put it in **Config → Your city** and "What's the weather?" works without naming a place.
**Pop-ups:** if Chrome blocks a site Jarvis opens, click the blocked-pop-up icon in the address bar and choose **Always allow**.

---

## How it works

```
 You speak ──► Web Speech API (in the browser) ──► text
                     │
        built-in command? ── yes ──► done instantly (time, timer, open site…)
                     │ no
                     ▼
   Browser ──► /api/chat on YOUR Flask server ──► Groq API (+ the list of 9 tools)
   (no key)         adds the secret key from .env     llama-3.3-70b → gpt-oss-120b → gpt-oss-20b
                    checks access code + limits        → qwen3.8-27b → llama-3.1-8b
                     │                                  (if one hits a rate limit, the next is tried)
                     ▼
        ┌──── AGENT LOOP (up to 4 rounds) ───────────────────────────┐
        │  AI answers with tool calls, e.g. get_weather("Lahore")    │
        │     ──► Jarvis runs the tool in the browser                │
        │         (Open-Meteo, Wikipedia, calculator, clock, tabs…)  │
        │     ──► sends the result back to the AI                    │
        │  …until the AI has what it needs and writes the answer     │
        └────────────────────────────────────────────────────────────┘
                     ▼
   /api/tts on the server ──► ElevenLabs ──► audio (or the browser voice as fallback)
```

Jarvis uses **function calling**. Every request includes a description of each tool (name, what it does, which inputs it takes, as a JSON schema). The AI does not run anything itself; it replies with a *tool call*. Jarvis runs that tool, sends the result back, and the AI decides what to do next. It might call another tool or give the final answer. The loop stops after 4 rounds, so a confused model can't run forever.

**Safety by design:**
- The calculator is a small hand-written parser. It never uses `eval`, so nothing the AI writes is run as code.
- Tool results are sent back as data, and links only open over `http`/`https`.
- If a model writes a broken tool call, the next model is tried. If every model fails, Jarvis answers without tools instead of crashing.

---

## Free limits

- **Groq:** limited per model per day. Jarvis rotates across 5 models, and instant commands use none. Your limits: https://console.groq.com/settings/limits
- **ElevenLabs:** 10,000 credits a month on the free plan (roughly 10–20 minutes of speech), non-commercial use. When it runs out, Jarvis switches to the browser voice.
- **Vercel:** free Hobby plan for personal projects.
- **Open-Meteo and Wikipedia:** free, no key. Open-Meteo is free for non-commercial use.

---

## Troubleshooting

| Problem | Fix |
|---|---|
| `pip` or `python` not recognised | Reinstall Python and tick **Add Python to PATH**, then reopen VS Code |
| Server says *Groq key: MISSING* | The file must be named exactly `.env` (not `.env.txt`) and sit next to `app.py` |
| "The Groq key on my server was rejected" | Check `GROQ_API_KEY` in `.env` (or in Vercel's Environment Variables, then Redeploy) |
| "This system is private" | Type the access code in **Config** |
| Microphone blocked | Click the icon at the left of the address bar → allow microphone → reload |
| Mic does nothing | Use Chrome or Edge with internet on (Firefox and Brave don't support it) |
| "You've reached this site's hourly limit" | Raise `CHAT_LIMIT_PER_HOUR` in Vercel (tool questions use about 2 calls each) |
| "Desktop mode is off" on your laptop | Start Jarvis with **Start Jarvis.bat** (or `py app.py`) and open `http://127.0.0.1:5000`, not the Vercel link |
| "Couldn't find … on this computer" | The app isn't installed where `desktop_apps.json` expects. Fix its `open` entry |
| Start Jarvis.bat closes straight away | Run `py -m pip install -r requirements.txt` once, and check `.env` is in the folder |
| Weather says it can't find a place | Add the country: "weather in Hyderabad, Pakistan" |

---

## Ideas to extend it

- **Study tools for any subject:** quiz me, flashcards, and spaced revision saved to memory
- **Focus sessions:** Pomodoro study timers with spoken check-ins
- **More tools:** dictionary, unit converter, news headlines
