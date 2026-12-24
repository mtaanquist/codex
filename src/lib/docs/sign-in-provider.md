# Signing in with a provider

Some Codex sites let you sign in with an account you already have
somewhere else, called a sign-in provider (for example Pocket ID, Authentik or
Keycloak). When the site you use has one, the sign-in page shows a button
that says "Sign in with" followed by the provider's name. If you do not see that
button, this site has no provider and you can skip this article.

## Sign in with the provider

1. On the sign-in page, select "Sign in with" and the provider's name.
2. Sign in at the provider's page.
3. You come back to Codex, signed in.

Codex does not ask for your authenticator code after a provider sign-in, even
if you use two-factor authentication.

Signing out of Codex can sign you out of the provider too, if whoever runs
this site has set that up and you signed in with the provider's button. You
are taken to the provider's page, which may ask you to confirm, and then back
to the Codex sign-in page. Otherwise signing out of Codex leaves you signed in
at the provider.

Signing out at the provider can sign you out of Codex too, if whoever runs
this site has set that up. The same can happen when the provider ends your
session there for another reason, for example when it runs out or an
administrator ends it. It then signs you out of Codex in every browser and on
every device where you were signed in at that moment, not only the one you
signed out on. Connected apps keep working.

If the page says that no account here is connected to that provider account,
connect it to your account first (see the next part), or read "New accounts"
below if you do not have an account yet.

## Connect the provider to your account

1. Sign in the usual way, with your email and password or a passkey.
2. Open the account menu at the top right, select Account settings, then
   Security, and find "Sign-in provider".
3. Type your current password, and the code from your authenticator app if you
   use two-factor authentication.
4. Select Connect followed by the provider's name, and sign in at the provider.
5. Back on the Security page, a note says the provider is connected. From now
   on you can use the provider's button on the sign-in page.

Each account here can connect one provider account, and a provider account can
be connected to only one account here.

Some sites connect the provider for you the first time you use its button,
when the provider has confirmed the same email address your account here uses.
You are signed in, and if this site sends email, you get one saying the
provider was connected. Any other device signed in to your account is signed
out, your connected apps and personal access tokens stop working, and sign-in
links already emailed to you no longer work, so connect your apps again
afterwards.

On those sites, an administrator account or an account with two-factor
authentication turned on is not connected straight away. After you sign in
at the provider, a page asks for your Codex password, and the 6-digit code
from your authenticator app if you use two-factor authentication. Enter them
and select "Connect and sign in": the provider is connected, you are signed
in, nothing else is signed out, and if this site sends email you get one
saying the provider was connected. After five wrong tries the page stops
working and you get an email about it. To try again, sign in with the
provider again, or sign in another way and connect the provider from the
Security page. If you have no password or cannot use your
app, select "Sign in another way" and connect the provider from the Security
page later. If the sign-in page says no account is connected, connect
from the Security page too.

## Disconnect the provider

Under "Sign-in provider", confirm it is you (type your current password next to
the provider, or use "Confirm with" at the top of the page, see below) and
select Disconnect. You stay signed in on this device. Every other device signed
in to your account is signed out, and your connected apps and personal access
tokens stop working, so connect them again afterwards.

To disconnect the provider, you need a password. If your account has none, set
one first (see "Accounts without a password" below), then disconnect. A passkey
is not enough.

If this site stops using a provider you connected, the Security page still
lists it so you can disconnect it, but it no longer signs you in or confirms
changes.

## New accounts

If you do not have an account here, selecting the provider's button can make
one for you. What happens depends on how this site takes new members:

- **Anyone can sign up:** your account is made and you are signed in.
- **Sign-ups need approval:** your account is made, and the page says an
  administrator reviews it before you can sign in. Try the button again once
  you are approved.
- **Invite only, or closed:** no account is made. If you have an invite code,
  sign up with it first, then connect the provider from the Security page.

The provider has to share your email address and say it has confirmed it. If
the page says your email address is not confirmed, confirm it at the provider
and try again, or sign up here with a password and connect the provider
afterwards.

If you already have an account with the same email address, the button signs
you in to it only on sites that connect accounts by email (see "Connect the
provider to your account" above). Otherwise, sign in another way and connect the
provider from the Security page.

## Accounts without a password

An account made through the provider has no Codex password; you sign in with
the provider's button. To also be able to sign in with your email and a
password, set one:

1. On the Security page, select "Confirm with" and the provider's name at the
   top, and sign in at the provider (see the next part).
2. Under Password, type a new password and select "Set password".

You can also select "Forgot your password?" on the sign-in page, which emails
you a link to set one. If no email arrives, ask whoever runs this site.

If this site stops using its provider while your account has no password,
the Security page says that nothing there can be confirmed. Sign out, select
"Forgot your password?" on the sign-in page, and follow the link in the email
to set a password. If no email arrives, ask whoever runs this site.

## Confirming changes with the provider

Some changes ask you to confirm it is you first: changing your email or
password, turning two-factor on or off, new recovery codes, adding or removing a
passkey, disconnecting a provider, signing out other devices, deleting the
account, letting apps connect, and personal access tokens.

With a provider connected, you can confirm any of these with it instead of
typing your password into each form. Connecting a provider always asks for
your password, and your authenticator code if you use two-factor
authentication.

To confirm with the provider:

1. At the top of the Security section (or Connected apps), select "Confirm
   with" followed by the provider's name.
2. Sign in again at the provider.
3. Back in Codex, a note says you are confirmed. For the next five minutes, the
   changes on the page do not ask for your password, though those that ask for
   your authenticator code still do. Turning off two-factor
   authentication and deleting the account ask you to tick "I understand"
   instead.

An account without a password always confirms this way. If the page says the
provider did not ask you to sign in again, sign out of the provider, then try
once more. If it says the provider did not say when you signed in, ask whoever
runs this site. If a change says your confirmation ran out, type your
password or confirm with the provider again.
