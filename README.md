# Quiz Blitz

A live quiz game for events. The host puts questions on a big screen; each team joins from a phone with a 6-digit PIN (or by scanning a QR code) and answers there. Faster correct answers score more points. No accounts or app installs needed.

Tested with 19 teams playing at once; it handles up to 200 per game.

## Put it online (free, about 10 minutes)

This is a small Node.js app, so it needs a host that runs Node and allows live connections (WebSockets). The steps below use **Render**; Railway, Fly.io or any server with Node 18+ work too.

1. Make a free account at **github.com** and create a new repository (for example `quiz-blitz`).
2. Upload everything in this folder to it: on the repository page choose **Add file → Upload files**, drag in the files, then **Commit changes**. (Don't upload `node_modules` if you have one.)
3. Make a free account at **render.com** and choose **New → Web Service**. Connect your GitHub account and pick the repository.
4. Use these settings:
   - Runtime: **Node**
   - Build command: `npm install`
   - Start command: `npm start`
   - Instance type: **Free** is fine for one event
5. Press **Create Web Service**. After a minute or two Render gives you an address like `https://quiz-blitz-abcd.onrender.com`. That's your site.

**Free hosting tip:** Render's free plan puts the site to sleep after about 15 minutes with no visitors, and the first visit afterwards takes up to a minute to wake it. Open the site yourself 5 minutes before the event starts and leave the host screen open. Don't let it sleep in the middle of a game: a sleeping server forgets games in progress. The paid "Starter" plan never sleeps, if you'd rather not think about it.

### Try it on your own computer first (optional)

Install Node.js from nodejs.org, then in this folder run:

```
npm install
npm start
```

Open http://localhost:3000. Phones on the same Wi-Fi can join at `http://YOUR-COMPUTER-IP:3000`.

## Running your event

**Before the event**
1. Open your site on the computer that drives the projector and press **Edit quizzes**. Make a **New quiz** and type your questions: 2 to 4 answers each, tick the circle next to the right answer, and pick a time limit.
2. Quizzes are saved in that computer's browser. To move a quiz to another computer, open **Copy or paste quiz as text**, press Copy, and paste it on the other machine. Keep that text somewhere safe as a backup.
3. Press **Practice solo** to play through your quiz and check it.

**On the day**
1. Choose your quiz and press **Host live**. The big screen shows the website address, a QR code and the game PIN.
2. Each team scans the QR code (or goes to the address and types the PIN) and enters a team name. Team names appear on the screen as they join. Tap a name twice to remove it.
3. Press **Start game**. Every question has a 3-second "get ready" moment, then the answers open on the phones. The question ends when the timer runs out or every team has answered; you can also press **End question now**.
4. After each question, press **Scoreboard** for the top 10, then **Next question**. Each team always sees its own place and score on its phone.
5. At the end you get a podium and the full ranking. **Copy results** puts it on your clipboard; **Play again with these teams** starts a fresh round with the same teams.

**If something drops**
- If a team's phone locks or the page reloads, they open the site again on the same phone and are put straight back in with their score.
- If the host screen closes, open the site again in the same browser tab (or press back/reopen the tab) and the game picks up where it was.
- Have one team member per table be the "answerer" so a team doesn't answer twice from two phones. (Each phone that joins counts as a separate team.)

## Scoring

A correct answer scores between 500 and 1000 points: the faster the answer, the more points. Answering several questions correctly in a row adds a streak bonus of 100 per question in the streak (up to +500). Wrong answers and no answer score 0. All timing is measured on the server, so a slow phone doesn't lose points to a lagging screen.

## Files

- `server.js`: the game server (runs games, timing and scoring)
- `index.html`: the website (host screen, team screens, quiz editor; the QR code uses the free qrcode-generator library from cdnjs)
