// Loaded first in every process of a local library. The app going away, also by
// a crash, closes the channel to it; that stops the process the way SIGTERM
// stops it on a server, which Windows cannot send.
process.on('disconnect', () => process.emit('SIGTERM'));
// The database's port belongs to the app alone, and an idle pool would keep the
// server alive after it has answered its last request.
process.on('sveltekit:shutdown', () => process.exit(0));
// A script that has done its work ends without waiting for the app.
process.channel?.unref();
