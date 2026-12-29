# The desktop app

Codex is also an app for macOS, Windows and Linux. The first time you open it, it asks where you want to write.

- **On this computer.** Your library is kept on this computer. There is no account and nothing to sign in to, and it works without the internet.
- **On a Codex server.** If you already have an account on a Codex site, make a key there: open Account settings, then Security, and select "Make a key" under "Link the desktop app". Paste the key in the app, and it opens the site and signs you in. You can also give the address of the site and sign in with your password or your sign-in provider. Passkeys may not work in the app, so use a key instead. A sign-in link from an email can be pasted like a key.

To choose again later, select "Change where your library is stored" in the menu at the top right of any page. The two are separate: a library on your computer is not sent to a server, and what is on a server is not copied to your computer.

## Installing it

Download the app from the [newest release](https://github.com/mtaanquist/codex/releases/latest). There is one for each system, for Intel and AMD processors (x64, on Linux also called amd64 or x86_64) and for ARM ones, such as Apple silicon (arm64).

The app is not signed with a certificate that Apple or Microsoft know, so the first start takes a step more.

- **macOS.** Open the .dmg file and drag Codex Writing to Applications. When you open it, macOS says that it could not verify the app. Select "Done", not "Move to Trash". Then go to System Settings, Privacy & Security, scroll down, and select "Open Anyway". It is there for about an hour after you tried.
- **Windows.** Run the .exe file. If a blue window says that Windows protected your PC, select "More info" and then "Run anyway". If there is no "Run anyway", Smart App Control is on, which lets no unsigned app through. Use Codex in a browser instead, on a server.
- **Linux.** On Debian, Ubuntu and systems made from them, install the .deb file. On others, make the .AppImage file executable and run it.

When it starts, and once a day after that, the app asks GitHub if there is a newer version, and tells you once when there is. Download it, quit Codex, and install it over the old one. Your library stays as it is. macOS and Windows may ask the same questions again.

## What is different on your computer

A library on your computer has everything that is about writing: the editor, planning, History, the Assistant, import and export. What needs other people or a web address is not there: public pages, Browse, review links, and accounts.

The Assistant, search by meaning, and listening with a voice service use a model you connect. Those you connect over the internet still need a connection, and the text they work on is sent to them.

## Moving from a website to the desktop app

You can take everything with you and go on writing without the website.

1. On the website, open your account page, go to Security, and find "Move to the desktop app". Prepare a library file and download it.
2. Open the desktop app and choose "Open a library file". If you already write somewhere in the app, select "Change where your library is stored" in the menu at the top right first.
3. Pick the file you downloaded.

The library file has all your writing, worldbuilding, notes, History and images. Published pages, passwords, and the keys of the services you connected are not in it, so enter those keys again in the app.

Nothing on the website changes. What you write in the app from then on is only in the app. When you are sure everything came along, you can delete the account on the website.

If the app already has a library, it asks before it opens the one from the file, and keeps the old one in a folder beside it.

If the app says that the file is from a newer Codex, install the newest version of the app and try again.

## Settings of the app

With a library on your computer, the menu at the top right has App settings in place of Account settings. On a server it has both.

Under Appearance, Desktop app has what only the app can do: the zoom, full screen, where your library is stored, and backups. The same is in the search: press Ctrl+K (Cmd+K on macOS) and type "zoom" or "back up", for example.

The sign-in page of a server, and all pages of one that runs an older Codex, do not have these. On Windows and Linux, press Alt to show a menu bar with them. On macOS they are in the File and View menus at the top of the screen.

## Backups

A library on your computer is only on your computer. If it breaks or gets lost, so does your writing, unless you have a backup.

Open App settings, then Appearance, Desktop app, and select "Choose the backup folder". Best is a folder on another disk, or one that a service such as Dropbox or iCloud keeps in sync. Codex then saves a library file there every day that you open it, and again when you quit if you have written since. It keeps those of the newest 14 days, and of those made by quitting the last of each day. "Back up now" saves one at once.

Quitting waits at most 30 seconds for the backup. When it takes longer, or the computer shuts down with Codex open, the backup is made the next time you open your library.

To go back to a backup, or to move to another computer, choose "Open a library file" as above and pick the backup.

Do not put the library itself in a synced folder, and do not copy it while Codex is open. The backups are made for that.

## Where your library is

"Show the library folder", in the same place, opens it. It is one folder with the database and your images. Removing the app does not remove the library.
