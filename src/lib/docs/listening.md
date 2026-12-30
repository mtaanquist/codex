# Listening to your writing

Select Listen on the editor's toolbar to have the open scene read aloud. Your device's own voices work without any setup and cost nothing. You can also connect a voice service, such as ElevenLabs, or a voice server of your own.

## The player

- **Play** and **Pause** start and pause the reading.
- **Previous paragraph** and **Next paragraph** skip back and forward.
- **Stop** ends the reading. The next Play starts at the top.

Pick a voice from the list in the player. Voices under "On this device" work without a connection. Voices under "Online" send your text to the company that makes the voice.

The player leaves out formatting marks, images, and TODO lines. If you edit the text while it reads, stop and play again to hear the change.

## Using a voice service

1. On your account page, open Voice and add a connection. Pick the service, or "OpenAI-compatible speech server" for a server of your own, and enter the key if it needs one. See [Connections](/docs/connections).
2. Select "Test connection". The service's voices are then listed under "Default voice". If a server cannot list its voices, type the voice's name.
3. Pick the voice and press Save.

The text you listen to is sent to the service, which may charge you for it. To keep an eye on the cost:

- Set the model's price on the connection, so Codex can work out what listening costs.
- Set a "Monthly spend cap" under Voice. The player stops before it goes over. The cap needs a price to work.

Leave "Model" and "Audio format" empty unless you want something other than the default.

### Saved audio

If the site has file storage, each paragraph is saved after it is read, so hearing it again is free. Editing the paragraph, or changing the voice, means it is read again. Audio you have not played for 90 days is deleted. The site may also limit how much audio you can save. Listening still works when you reach the limit.

## A voice for one universe or story

Open the universe's or story's settings and pick a voice under Voice. A story's voice is used before its universe's, and a universe's before the one on your account.

## Narrating a chapter or story ahead of time

With a voice service, you can have a whole chapter or story read and saved in one go.

- **A chapter**: right-click it in the sidebar and choose "Narrate chapter...".
- **A story**: open the story's settings, then Voice, and select "Narrate the story...".

You first see how many characters it sends and what that costs. It then runs in the background, and you can stop it under "Background jobs" in the top bar. If it stops early, for example at your spend cap, start it again to carry on from there.

Narrating needs a site with file storage that saves audio.

## If it does not work

- **The player stops at a paragraph.** It says why, for example that your account with the service is out of credits. Press Play to try again, or pick a device voice.
- **The player says a paragraph is not saved yet.** A service voice reads the saved text. Wait for the scene to save and press Play again.
- **Codex is not allowed to connect to your server.** The site blocks servers on private networks unless an admin allows them. Ask the admin to allow the address in the message.
