// What an account with no password and no usable sign-in provider is told on
// Account > Security: nothing there can be confirmed until it has a password.
// Shared by the page's notice and the server's refusal.
export const NO_WAY_TO_CONFIRM =
	'This account has no password, and no sign-in provider this instance uses is connected to it, so changes here cannot be confirmed. To set a password, sign out, choose "Forgot your password?" on the sign-in page, and follow the link in the email. If no email arrives, ask whoever runs this instance.';
