# Pitch Cue

A random stream of tones for **snap-judgment / instant-composition dance practice**.
Each tone's **pitch tells you how long it lasts**: the highest pitch is the shortest note,
the lowest pitch is the longest. Learn the key, press Start, and fill each tone with the
first movement that comes to you, without looking ahead or going back.

It is a single static page (HTML + JavaScript + the Web Audio API). Nothing to install:
open `index.html` in a browser, or serve the folder with GitHub Pages.

## How it works

- Press **Start** (or the space bar). An optional 4-beat count-in plays, then tones follow
  one after another, each chosen at random from the tone set.
- Every note lasts an exact number of beats (or ½ beat) at the current tempo. Each note
  ends with a tiny gap, so two equal notes in a row are heard as two notes.
- The next note is never shown in advance: you hear it when it starts.

## Settings

| Setting | What it does |
| --- | --- |
| Tempo (BPM) | Beats per minute. A change takes effect from the next note. |
| Number of tones | 2–8 pitch/length pairs. |
| Note lengths | Doubling ladders (½, 1, 2, 4 … / 1, 2, 4, 8 … / 2, 4, 8, 16 …), counting (1, 2, 3, 4 … beats), or **Custom**: type any length in the tone key. Lengths are always kept in order, so the higher pitch is always the shorter note. |
| Pitch intervals | Wide, easy-to-tell intervals: stacked fifths (default, every tone a different note name), fifth/octave, octaves, or major-chord tones. |
| Lowest pitch | The pitch of the longest note; the others are stacked above it. |
| Randomness | *Every length equally likely* (long notes then fill most of the time) or *Equal total time per length* (short notes are chosen more often). |
| No immediate repeats | Never the same tone twice in a row. |
| Beat click | A quiet click on every beat; the beat a note starts on is accented. |
| Show length on screen | Show the length in big type, or only the pitch name (for ear training). |
| Use (tone key) | Leave a tone out of the random choice without changing the key. |
| ▶ (tone key) | Hear one tone for its full length at the current tempo. |
| Replay the same sequence + Seed | With this on, Start plays the identical series for that seed and the same settings, so you can rehearse what you made. With it off, each Start makes a new seed (shown, so you can go back to it). |

The **score log** lists every note that sounded with its bar.beat position (in 4/4) and time,
and can be copied as text to keep with your video or notes. Settings are saved in your browser.

On iPhone, Web Audio is silent while the ringer switch is on mute; flip it off.
