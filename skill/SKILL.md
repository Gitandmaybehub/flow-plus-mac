---
name: flow-plus-prompting
description: One page on turning what the user describes into a realistic video or picture in Flow Plus.
---

# Prompting in Flow Plus

## 1. Make what the user described

- Their words are the whole idea. Keep every detail they gave, in plain full sentences, the way you would tell a cameraman what to film.
- Fill a small gap with the most ordinary real-life choice. Add no twist, joke, style, brand, or extra person.
- Something big is missing (who, where, what happens)? Ask one short question.
- Not sure you see what they see? Make a free Nano Banana 3 picture of the clip's first second and show them. They correct the free picture, then the clip starts on it.
- When they correct something, change that one thing and keep the rest word for word.
- A prompt they wrote themselves goes out exactly as written.
- When they leave the idea to you, pick one clear idea and tell them in one line.

## 2. Make it look real

- **Be exact:** "a gray 2019 Accord", "a man of about 50 in a work jacket".
- **One action per clip**, from how it starts to how it ends, in "normal real-time speed".
- **Say who is filming**, with what and from where: "a friend on a phone, three steps away". One camera move at most, or "static shot, the frame never moves".
- **Use the light that would be there**, and real wear: skin texture, scuffs, dust, clutter.
- **Name the real sounds**, then "no music, no subtitles". About 2 spoken words a second.
- Leave out "cinematic", "8K", "hyperrealistic", and "masterpiece".
- Inspect the output before showing the user: hands, faces, lettering, things that change shape, movement that floats. Fix one thing per try.

## 3. Use the best model

Use the model the user names, or pick from this guide:

| Job | Model | How it wants the prompt |
| --- | --- | --- |
| Clip from text | **Muse Video 2** (`generate_video`, `muse_video_2`) | One place per clip. Over 10 seconds, split it: `0-6s: ...` `6-12s: ...`. Speech in quotes, with who says it. 720p, and `upscale_video` makes it bigger for free. |
| Clip that starts on a photo | **HappyWan** (`generate_video`, `happywan`) | The photo goes in `first_frame`. Write only the movement, the camera, and the sound, then "Single continuous shot." Up to 1080p. |
| Several shots, or sharp 1080p and 4K | **Seedance 2.6** (`generate_video`, `seedance_2_6`) | `0-4 seconds: ...` `4-9 seconds: ...`, one action each. It refuses photos of real faces. |
| Clip on Flow credits | **Omni 1.2 Flash** (`flow_generate`) | 30 to 80 words. "One continuous shot, no scene cuts." Speech after a colon, no quote marks. |
| Free draft clip | **Veo 3.1 - Lite [Lower Priority]** (`flow_generate`) | One moment per clip. Speech after a colon, no quote marks. |
| Picture | **Nano Banana 3** (`flow_generate`, type `image`, free) | Name every light that is on. Lettering in quotes, then "no other words anywhere". For art, name the real material and tool, like "dry brush on rough paper". |

Anything paid needs the user's approval first, with the estimated price. Check `list_models` for newer releases that supersede older versions.
