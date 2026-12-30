# The desktop app

Codex is also an app for macOS, Windows, and Linux. When you first open it, choose where to write:

- **On this computer.** Your library is stored on your computer. You need no account, and it works without the internet.
- **On a Codex server.** You sign in to a Codex site you already have an account on.

The two are separate, and nothing is copied between them. To choose again, select "Change where your library is stored" in the menu at the top right.

## Installing it

Download the app from the [newest release](https://github.com/mtaanquist/codex/releases/latest). Pick arm64 for an Apple silicon Mac or another ARM computer, and x64 (or amd64, x86_64) for one with an Intel or AMD processor.

The app is not signed, so your computer warns you the first time you open it.

- **macOS**: open the .dmg file and drag Codex Writing to Applications. Open it, and select "Done" in the warning, not "Move to Trash". Then go to System Settings, Privacy & Security, scroll down, and select "Open Anyway".
- **Windows**: run the .exe file. In the blue window, select "More info", then "Run anyway". If there is no "Run anyway", Smart App Control is blocking the app, and you need to use Codex in a browser instead.
- **Linux**: install the .deb file on Debian, Ubuntu, and similar systems. On others, make the .AppImage file executable and run it.

The app tells you when there is a new version. To update, quit Codex, then download the new version and install it over the old one. Your library is kept.

## Signing in to a server

1. On the Codex site, open your account page, then Security.
2. Under "Link the desktop app", select "Make a key" and copy it.
3. Paste the key in the app within 15 minutes.

You can also enter the site's address and sign in as usual. Passkeys may not work in the app.

## Writing on your computer

A library on your computer has everything for writing: the editor, planning, notes, History, the Assistant, import, and export. Publishing, Browse, and review links need a server.

The Assistant and voice services still need a connection if they run on the internet, and the text they work on is sent to them.

## Moving from a website to the app

1. On the website, open your account page, then Security, and find "Move to the desktop app". Prepare a library file and download it.
2. In the app, find "Open a library file" on the start page, select "Choose a file", and pick it. If you already use the app, select "Change where your library is stored" first to get to that page.

The file has all your writing, notes, History, and images. Published pages, passwords, and the keys of connected services are not included, so enter those keys again.

Your account on the website is not changed. If the app already has a library, it asks first and keeps the old one in a folder beside the new one.

## Backups

A library on your computer is not stored anywhere else, so set up a backup:

1. Open App settings, then Appearance, then Desktop app.
2. Select "Choose the backup folder". Pick a folder on another disk, or one that a service such as Dropbox or iCloud syncs.

Codex saves a backup there each day you use it, and when you quit after writing. It keeps the last 14 days. "Back up now" saves one at once.

To restore a backup or move to another computer, open the backup the same way.

Do not put the library itself in a synced folder. That can damage it. "Show the library folder" shows where it is.

## App settings

Zoom, full screen, and backups are under Appearance, then Desktop app. You can also press Ctrl+K and type, for example, "zoom".

If you do not see these settings, press Alt on Windows or Linux to show a menu bar. On macOS, use the File and View menus.
