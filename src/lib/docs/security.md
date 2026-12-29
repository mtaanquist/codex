# Keeping your account secure

The Security section of your account page (reach it from the avatar menu) holds
your password, sign-in protection, active sessions, and the two ways to take
your work out or close the account.

## Confirming it is you

Changing your email or password, turning two-factor on or off, new recovery
codes, adding or removing a passkey, connecting or disconnecting a sign-in
provider, signing out everywhere else, deleting the account, letting apps
connect, and making a personal access token all ask you to confirm it is you
first. Type your password into the form. If you sign in with an outside
provider, you can confirm with it instead; see
[Signing in with a provider](/docs/sign-in-provider). Connecting a provider
always asks for your password. If you use two-factor authentication, that,
turning two-factor off, new recovery codes, adding a passkey, letting apps connect and making a
personal access token also ask for your authenticator code. Wrong codes count
toward the same daily limit as at sign-in.

## Password and email

If your account was made by signing in with an outside provider, it has no
password until you set one; see [Signing in with a provider](/docs/sign-in-provider).

Change your password by entering your current one and the new one; this signs
out your other sessions, disconnects every app listed under Connected apps, and revokes your personal access tokens. A password needs at least 8 characters. Changing your email sends a confirmation link to the
new address, and the change only takes effect once you follow that link, so a
typo can never lock you out.

Codex emails you when your password changes, when a change of email address is
asked for (at the old address), when two-factor is turned off, and when a passkey
or sign-in provider is added, if this site can send mail. If one of these was
not you, set a new password with "Forgot your password?" on the sign-in page
straight away.

## Two-factor authentication

Two-factor adds a code from an authenticator app on top of your password. To
turn it on, select Set up, scan the QR code (or type the key) into your app,
then enter a code and your password to confirm. You are shown a set of recovery
codes once: save them somewhere safe, as each one signs you in if you lose the
app. When it is on, you can regenerate the recovery codes or turn it off; both
ask for your password and a code first: the current one from your app, or a
recovery code if you lost the app. Turning it off asks you to confirm once more
(or to tick "I understand", if you confirmed with a sign-in provider).

After your password at sign-in, you are asked for a code. If you have lost both
the app and your recovery codes, an admin can reset two-factor on your account.

## Passkeys

A passkey signs you in with your device's own check (a fingerprint, face, or PIN)
instead of a password, and skips the two-factor step. Add one with "Add a
passkey" and follow your browser's prompt; name it so you can tell your devices
apart. Removing a passkey asks for your password, and signs out your other
devices and disconnects your connected apps and personal access tokens, as a
password change does. On the sign-in page, "Use a
passkey instead" signs you in with any passkey registered to the account.

## Sign-in provider

If whoever runs this site has set up an outside sign-in provider, the
sign-in page shows a button for it, and the Security section has a Sign-in
provider part where you connect it to your account and disconnect it again.
Disconnecting signs out your other devices and disconnects your connected apps
and personal access tokens, as a password change does. See
[Signing in with a provider](/docs/sign-in-provider) for the steps, new
accounts made through the provider, and confirming changes with it.

When you set a new password with "Forgot your password?", the page that
confirms it lists any provider account connected to yours. If you did not
connect it, sign in and disconnect it under Sign-in provider in Account >
Security, which also signs out any device that signed in with it.

## Sign-in link

If you do not have your password to hand, select "Email me a sign-in link
instead" on the sign-in page and enter your email address. The email holds a
link that signs you in once and is good for 15 minutes; asking again replaces
the earlier link. If two-factor is on, you are still asked for a code. Your
password stays the same. If you open the link while already signed in, sign out
first and then open the link from the email again.

## Link the desktop app

"Link the desktop app" makes a key for the [desktop app](/docs/desktop). Paste it
in the app, and it opens this site and signs you in, so you do not need the
address or your password there. The key works once and for 15 minutes, and a new
one replaces the last. Making it asks for your password, and if two-factor is on,
the app asks for a code. If the app is signed in to another account on this site,
sign out there first. Do not give a key to anyone: it signs in as you.

## Active sessions

The sessions list shows where you are signed in. Revoke any one of them, or sign
out everywhere else at once, if you used a shared or lost device. Signing out
everywhere else asks for your password. Signing out in a browser removes the copy of your
stories that Codex keeps there, once the server has signed you out, so it needs a connection. A session that ends any other way (revoked
from this list, signed out everywhere else, ended by a new password, or simply run out) removes less:
that browser drops its copy of your stories the next time it opens Codex with a connection, but words
and changes you had not sent yet stay on it, with the scenes they belong to and any notes about changes
made elsewhere. They stay until you sign in there again, or until someone clears the site's data in
that browser's settings, and anyone using that browser can read them until then. The sign-in page in
that browser says how many are waiting (never the words themselves) and offers to download them as a
file or discard them; on a browser marked as a shared computer it does not offer a download. That is
only a convenience, not a protection: anyone at that browser can untick the box, or read the
browser's storage directly. For a lost or shared
device, revoking its session stops it from reaching your account, but does not remove those. See
[Writing offline](/docs/offline).

## Export everything

Select "Prepare everything (.zip)" to build a single zip of everything you own:
every universe, story, scene, entity, and note, as markdown. Drafts that wait on
a scene for you to keep or discard are in it too, one file per draft in the
story's waiting-drafts folder. To bring a story back with its waiting drafts,
zip that story's folder from the export and import it as a story. Images placed in
your text and story covers are bundled in; other uploads, such as images used as
entity badges, are not. The file is prepared in the background; it appears below
the button when it is ready, and a bell notification tells you too. Reload the
page if you do not see it yet, then select Download. If an export shows as
Failed, select the button again to prepare a new one. This is the safety net to
run before deleting your account.

## Move to the desktop app

"Move to the desktop app" prepares a library file: one file with everything you
own, History and all images included, that the [desktop app](/docs/desktop) opens
to go on writing on your own computer. It is not for reading; the export above
is.

## Delete your account

Delete asks for your password and then asks you to confirm (or to tick "I
understand", if you confirmed with a sign-in provider). It deactivates the
account at once and takes down anything you published. The full removal
happens after a short grace period, during which an emailed link can cancel it
and bring the account back.
If you cancel, your published stories stay down until you publish them again.
After the grace period everything is erased for good. Export first if you want
to keep anything.

In the browser you delete it from, Codex first sends what waits there and asks
before removing anything not yet sent; once the deletion is done, it removes
the copy of your stories and anything unsent from that browser. Every other
browser you were signed in to is signed out, as if its session had been
revoked from the sessions list: it drops its copy of your stories, but keeps
words and changes not yet sent until the site's data is cleared there (or you
cancel the deletion and sign in there again).
