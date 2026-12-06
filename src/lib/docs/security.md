# Keeping your account secure

The Security section of your account page (reach it from the avatar menu) holds
your password, sign-in protection, active sessions, and the two ways to take
your work out or close the account.

## Confirming it is you

Changing your email or password, turning two-factor on or off, new recovery
codes, adding or removing a passkey, signing out everywhere else, deleting the
account, and letting apps connect all ask you to confirm it is you first. Type
your password into the form.

If you sign in with an outside provider (the "Sign in with" button on the
sign-in page), a "Confirm with" button at the top of the Security section takes
you to that provider to sign in again. When you come back, the forms on the
page skip the password for the next five minutes. If the provider does not ask
you to sign in again, sign out of it and try once more.

## Password and email

If your account was made by signing in with an outside provider, it has no
password. To add one, confirm with your provider, then enter a new password
under Password and select "Set password". You can also use "Forgot your
password?" on the sign-in page, which emails you a link to set one.

Change your password by entering your current one and the new one; this signs
out your other sessions, disconnects every app listed under Connected apps, and revokes your personal access tokens. A password needs at least 8 characters. Changing your email sends a confirmation link to the
new address, and the change only takes effect once you follow that link, so a
typo can never lock you out.

## Two-factor authentication

Two-factor adds a code from an authenticator app on top of your password. To
turn it on, select Set up, scan the QR code (or type the key) into your app,
then enter a code and your password to confirm. You are shown a set of recovery
codes once: save them somewhere safe, as each one signs you in if you lose the
app. When it is on, you can regenerate the recovery codes or turn it off; both
ask for your password first.

After your password at sign-in, you are asked for a code. If you have lost both
the app and your recovery codes, an admin can reset two-factor on your account.

## Passkeys

A passkey signs you in with your device's own check (a fingerprint, face, or PIN)
instead of a password, and skips the two-factor step. Add one with "Add a
passkey" and follow your browser's prompt; name it so you can tell your devices
apart. Removing a passkey asks for your password. On the sign-in page, "Use a
passkey instead" signs you in with any passkey registered to the account.

## Sign-in provider

If whoever runs this instance has set up an outside sign-in provider, the
sign-in page shows a button for it, and the Security section has a Sign-in
provider part. To use it with your account, enter your password (and your
authenticator code if two-factor is on), select Connect followed by the
provider's name, and sign in at the provider. Once connected, you can sign in
with the provider's button instead of your password. Signing in through the
provider does not ask for your authenticator code. Each account can connect one
provider account, and a provider account can be connected to only one account
here. To stop using it, confirm it is you (your password, or Confirm with the
provider at the top of the section), then select Disconnect. Disconnecting, or
removing a passkey, is refused while it is your only way to sign in: set a
password or add a passkey first.

If you do not have an account here yet, the provider's button can make one,
when this instance lets people sign up on their own. The provider must have
confirmed your email address. If it has not, confirm your email address at the
provider and try again, or create an account with a password and connect the
provider afterwards.

When you set a new password with "Forgot your password?", the page that
confirms it lists any provider account connected to yours. If you did not
connect it, sign in and disconnect it under Sign-in provider.

## Sign-in link

If you do not have your password to hand, select "Email me a sign-in link
instead" on the sign-in page and enter your email address. The email holds a
link that signs you in once and is good for 15 minutes; asking again replaces
the earlier link. If two-factor is on, you are still asked for a code. Your
password stays the same. If you open the link while already signed in, sign out
first and then open the link from the email again.

## Active sessions

The sessions list shows where you are signed in. Revoke any one of them, or sign
out everywhere else at once, if you used a shared or lost device. Signing out
everywhere else asks for your password.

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

## Delete your account

Delete asks for your password, then deactivates the account at once and takes
down anything you published. The full removal happens after a short grace
period, during which an emailed link can cancel it and bring the account back.
If you cancel, your published stories stay down until you publish them again.
After the grace period everything is erased for good. Export first if you want
to keep anything.
