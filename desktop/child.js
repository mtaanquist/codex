// Loaded first in every process of a local library. The app going away, also by
// a crash, closes the channel to it; that stops the process the way SIGTERM
// stops it on a server, which Windows cannot send.
let leaving = false;
process.on('disconnect', () => {
	leaving = true;
	// As with the signal, a process that has no handler yet just ends.
	if (process.listenerCount('SIGTERM') === 1) process.exit();
	process.emit('SIGTERM');
});
// A real signal is ignored. Logging out sends one to every process at once, and
// the database has to outlast the page's last save.
const emit = process.emit;
process.emit = /** @type {typeof emit} */ (
	/** @param {any[]} args */
	(...args) =>
		!leaving && (args[0] === 'SIGTERM' || args[0] === 'SIGINT')
			? true
			: Reflect.apply(emit, process, args)
);
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => {});
// The database's port belongs to the app alone, and an idle pool would keep the
// server alive after it has answered its last request.
process.on('sveltekit:shutdown', () => process.exit(0));
// A script that has done its work ends without waiting for the app.
process.channel?.unref();
// They write to a log on the disk that holds the library. When it is full the
// log goes without, rather than end the process and every save after it.
for (const output of [process.stdout, process.stderr]) output.on('error', () => {});
