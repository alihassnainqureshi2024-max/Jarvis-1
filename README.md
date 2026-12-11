# J.A.R.V.I.S. — Voice AI Assistant

A voice assistant with a sci-fi "orbital command" dashboard. You speak, it understands, thinks with a free AI model and talks back. It can open websites, search, play YouTube, set timers and remember facts about you.

The website is plain HTML, CSS and JavaScript. A small **Python Flask server** keeps the API keys secret in a `.env` file, so visitors never need a key of their own.

![Jarvis screenshot](screenshot.png)

---

## Features

| | |
|---|---|
| 🎙️ **Voice input** | Click the mic, press **Space**, or turn on **Wake** and just say *"Jarvis, …"* |
| 🧠 **AI brain** | Groq (free). If one model hits its free limit, Jarvis switches to the next one automatically (5 models) |
| 🔊 **Voice output** | ElevenLabs voice, or the free browser voice as a fallback |
| 🖐️ **Actions (agent)** | Opens websites, Google searches, YouTube, timers and memory, all by voice. The AI triggers these with action tags |
| 💾 **Memory** | *"Remember that my exam is on Monday"* — used in every future answer |
| ⚡ **Instant commands** | Time, date, timers and "open YouTube" are answered without the AI, which saves free quota |
| 🔐 **Secure backend** | Keys live in `.env` on the server. Optional access code + per-visitor hourly limits protect your free quota |
| 🖥️ **Orbital Command HUD** | Live dashboard: AI response-time graph, which AI models are online, words spoken, frame rate, memory, network, battery, activity trace, orbiting satellites with live labels |

---

## Project structure

```
jarvis/
├── app.py             Flask server: serves the website, talks to Groq + ElevenLabs
├── requirements.txt   Python packages
├── .env.example       Template for your keys (safe to share)
├── .env               YOUR KEYS (you create this; never uploaded, see .gitignore)
├── .gitignore         Keeps .env and other private files off GitHub
├── README.md
├── screenshot.png
└── public/            The website
    ├── index.html     Layout: start screen, HUD panels, settings
    ├── style.css      The sci-fi look + layout for laptop, desktop and phone
    └── script.js      Speech in/out, AI calls with model fallback, commands, timers, memory, live HUD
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

## Put it online for free (Render)

[Render](https://render.com) runs the Flask server for free and gives you a public HTTPS link.

1. Upload the project to **GitHub** (the `.gitignore` keeps your `.env` out).
2. Sign in to **render.com** with GitHub, then click **New → Web Service** and pick your `jarvis` repository.
3. Settings:
   - **Runtime:** Python 3
   - **Build command:** `pip install -r requirements.txt`
   - **Start command:** `gunicorn app:app`
   - **Instance type:** Free
4. Under **Environment Variables**, add the same keys as your `.env`: `GROQ_API_KEY`, `ELEVENLABS_API_KEY`, `ELEVENLABS_VOICE_ID` and an **`ACCESS_CODE`**.
5. Click **Create Web Service**. After a few minutes you get a link like `https://jarvis-xxxx.onrender.com`.

**Free plan notes:** the server sleeps after 15 minutes without visitors, and the first visit after that takes about a minute to wake it.

### Protecting your keys when the site is public
- **Set an `ACCESS_CODE`.** Without it, anyone with your link can use your Groq and ElevenLabs quota. With it, visitors must type the code in **Config** first. Give the code only to people you trust (teachers, interviewers).
- **Hourly limits per visitor:** `CHAT_LIMIT_PER_HOUR` (default 60) and `TTS_LIMIT_PER_HOUR` (default 40).
- The server only allows the 5 Jarvis AI models, caps answer length and conversation size, and never sends the keys to the browser.
- Never paste a key into `script.js` or any other file that goes to GitHub.

---

## Things to say

| Say | What happens |
|---|---|
| "What time is it?" / "What's the date?" | Instant answer |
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
**Pop-ups:** if Chrome blocks a site Jarvis opens, click the blocked-pop-up icon in the address bar and choose **Always allow**.

---

## How it works

```
 You speak ──► Web Speech API (in the browser) ──► text
                     │
        built-in command? ── yes ──► done instantly (time, timer, open site…)
                     │ no
                     ▼
   Browser ──► /api/chat on YOUR Flask server ──► Groq API
   (no key)         adds the secret key from .env     llama-3.3-70b → gpt-oss-120b → gpt-oss-20b
                    checks access code + limits        → qwen3.8-27b → llama-3.1-8b
                     │                                  (if one hits a rate limit, the next is tried)
                     ▼
   Reply + action tags like [[OPEN: https://…]] [[TIMER: 300 | pasta]] [[REMEMBER: …]]
                     │
                     ├──► actions run in the browser (open tab, timer, memory)
                     ▼
   /api/tts on the server ──► ElevenLabs ──► audio (or the browser voice as fallback)
```

The AI gets a **system prompt** with Jarvis's personality, the current date and time, your saved memories and a list of **action tags** it may use. The app reads those tags from the reply and carries them out. That is what makes Jarvis an **agent** rather than just a chatbot.

---

## Free limits

- **Groq:** limited per model per day. Jarvis rotates across 5 models, and instant commands use none. Your limits: https://console.groq.com/settings/limits
- **ElevenLabs:** 10,000 credits a month on the free plan (roughly 10–20 minutes of speech), non-commercial use. When it runs out, Jarvis switches to the browser voice.
- **Render:** free web service; sleeps after 15 minutes without visitors.

---

## Troubleshooting

| Problem | Fix |
|---|---|
| `pip` or `python` not recognised | Reinstall Python and tick **Add Python to PATH**, then reopen VS Code |
| Server says *Groq key: MISSING* | The file must be named exactly `.env` (not `.env.txt`) and sit next to `app.py` |
| "The Groq key on my server was rejected" | Check `GROQ_API_KEY` in `.env` (or on Render) and restart the server |
| "This system is private" | Type the access code in **Config** |
| Microphone blocked | Click the icon at the left of the address bar → allow microphone → reload |
| Mic does nothing | Use Chrome or Edge with internet on (Firefox and Brave don't support it) |
| Render link loads slowly | It was asleep. Wait about a minute and it wakes up |

---

## Ideas to extend it

- **Study mode:** "Quiz me on O Level Physics", with scores and weak topics saved to memory
- **Focus sessions:** Pomodoro study timers with spoken check-ins
- **Real tool calling:** use Groq's function-calling API instead of action tags
- **Weather:** the free Open-Meteo API for "What's the weather in Sukkur?"
