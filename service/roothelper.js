// WebDroid Explorer's root helper: Android's own files, on WebDroid x86.
//
// On webOS the file service runs as root and sees the whole device. On WebDroid x86
// (Android, with Lunacy as the whole system) it runs as an app; for Android's own
// folders it asks Lunacy (palm://org.webdroid.root, which allows com.palm.* services
// once the user says yes) to start this program as root. It speaks topaz-net's line
// protocol (native/topaz-net.c), so the service treats Android's files as one more
// site ("android://system/..."):
//
//   open  android ...            -> ok
//   home                         -> "path\t/"
//   ls    path                   -> "e\t<1 folder, 0 not>\t<size>\t<mtime>\t<name>" lines
//   stat  path                   -> one "e" line
//   get   remote  local          -> "p\t<bytes so far>" lines (local: a real path)
//   put   local   remote         -> "p\t<bytes so far>" lines
//   mkdir path | rmdir path | rm path | mv from to
//   quit
//
// Each request ends with "ok" or "err\t<kind>\t<message>". Fields are separated by
// tabs; in each, '%', tab, CR and LF are written %XX. Its input and output are one
// socket, handed over by Lunacy.
//
// What it makes takes the owner and group of the folder it goes in, so a file
// brought into Lunacy's storage stays Lunacy's, and a file replaced keeps its owner
// and mode. A change refused because the disk is read-only (Android's system
// partitions) remounts that disk read-write and tries once more: the app only asks
// for changes while "Allow System Changes" is on.
//
// It runs in Lunacy's own Node (WebDroid x86 only), outside Lunacy's path mapping.
// GPL-3.0, like the rest of Topaz Explorer.

var fs = require("fs");
var child_process = require("child_process");

var BUF = 256 * 1024;
var PROGRESS_STEP = 256 * 1024;

var input = process.stdin;
var output = process.stdout;
var text = "";
var busy = false;
var lines = [];

function esc(s) {
	return String(s === undefined || s === null ? "" : s).replace(/[%\t\r\n]/g, function(c) {
		var h = c.charCodeAt(0).toString(16).toUpperCase();
		return "%" + (h.length < 2 ? "0" : "") + h;
	});
}

function unesc(s) {
	return String(s || "").replace(/%([0-9A-Fa-f]{2})/g, function(m, h) {
		return String.fromCharCode(parseInt(h, 16));
	});
}

function send(fields) {
	var out = [];
	for (var i = 0; i < fields.length; i++) {
		out.push(esc(fields[i]));
	}
	output.write(out.join("\t") + "\n");
}

// The protocol's kind of failure for a system error.
function kindOf(e) {
	switch (e && e.code) {
	case "ENOENT":
	case "ENOTDIR":
		return "notfound";
	case "EEXIST":
		return "exists";
	case "EACCES":
	case "EPERM":
	case "EROFS":
		return "denied";
	case "ENOTEMPTY":
		return "notempty";
	}
	return "io";
}

function fail(e) {
	send(["err", kindOf(e), e && e.message ? e.message : String(e)]);
	next();
}

function ok() {
	send(["ok"]);
	next();
}

function entry(name, st) {
	return ["e", st.isDirectory() ? "1" : "0", String(st.isDirectory() ? 0 : st.size), String(Math.floor(st.mtime.getTime() / 1000)), name];
}

function parentOf(path) {
	var at = path.lastIndexOf("/");
	return at <= 0 ? "/" : path.substring(0, at);
}

// Give a new file or folder the owner and group of the folder it is in.
function likeParent(path) {
	try {
		var p = fs.statSync(parentOf(path));
		fs.chownSync(path, p.uid, p.gid);
	} catch (e) {}
}

// The mount a path is on, from /proc/mounts.
function mountOf(path) {
	var best = "/";
	var list;
	try {
		list = fs.readFileSync("/proc/mounts", "utf8").split("\n");
	} catch (e) {
		return best;
	}
	for (var i = 0; i < list.length; i++) {
		var dir = (list[i].split(" ")[1] || "").replace(/\\040/g, " ");
		if (dir && (path === dir || path.indexOf(dir === "/" ? "/" : dir + "/") === 0) && dir.length >= best.length) {
			best = dir;
		}
	}
	return best;
}

// Do a change; if the disk is read-only, open it for changes and do it again.
function change(path, work, done) {
	try {
		work();
		done(null);
	} catch (e) {
		if (e.code !== "EROFS") {
			done(e);
			return;
		}
		var dir = mountOf(path);
		var mount = child_process.spawn("/system/bin/mount", ["-o", "remount,rw", dir]);
		mount.on("error", function() {
			done(e);
		});
		mount.on("exit", function(code) {
			if (code !== 0) {
				done(e);
				return;
			}
			try {
				work();
				done(null);
			} catch (e2) {
				done(e2);
			}
		});
	}
}

function after(err) {
	if (err) {
		fail(err);
	} else {
		ok();
	}
}

// Copy a file, telling how far it has got. The copy keeps the mode of what it
// replaces (or the original's), and the owner of the folder it goes in.
function copyFile(from, to, done) {
	var st;
	try {
		st = fs.statSync(from);
	} catch (e) {
		done(e);
		return;
	}
	var mode = st.mode & 4095;
	var kept = null;
	try {
		kept = fs.statSync(to);
	} catch (e0) {}
	var inFd;
	var outFd;
	function open() {
		inFd = fs.openSync(from, "r");
		outFd = fs.openSync(to, "w", kept ? kept.mode & 4095 : mode);
	}
	change(to, open, function(err) {
		if (err) {
			if (inFd !== undefined) {
				try { fs.closeSync(inFd); } catch (e1) {}
			}
			done(err);
			return;
		}
		var buf = Buffer.alloc(BUF);
		var total = 0;
		var told = 0;
		function step() {
			var n;
			try {
				n = fs.readSync(inFd, buf, 0, BUF, null);
				if (n > 0) {
					fs.writeSync(outFd, buf, 0, n);
				}
			} catch (e2) {
				finish(e2);
				return;
			}
			if (n <= 0) {
				finish(null);
				return;
			}
			total += n;
			if (total - told >= PROGRESS_STEP) {
				told = total;
				send(["p", String(total)]);
			}
			setImmediate(step);
		}
		function finish(e3) {
			try { fs.closeSync(inFd); } catch (e4) {}
			try { fs.closeSync(outFd); } catch (e5) {}
			if (!e3) {
				if (kept) {
					try { fs.chownSync(to, kept.uid, kept.gid); } catch (e6) {}
				} else {
					likeParent(to);
				}
				try { fs.utimesSync(to, st.atime, st.mtime); } catch (e7) {}
			}
			done(e3);
		}
		step();
	});
}

function run(f) {
	var cmd = f[0];
	var a = f[1] || "";
	var b = f[2] || "";
	var st;
	if (cmd === "open") {
		ok();
	} else if (cmd === "home") {
		send(["path", "/"]);
		ok();
	} else if (cmd === "quit") {
		process.exit(0);
	} else if (cmd === "ls") {
		var names;
		try {
			names = fs.readdirSync(a);
		} catch (e) {
			fail(e);
			return;
		}
		for (var i = 0; i < names.length; i++) {
			var p = (a === "/" ? "" : a) + "/" + names[i];
			try {
				st = fs.statSync(p);
			} catch (e1) {
				try {
					// A link to nothing still shows, as itself.
					st = fs.lstatSync(p);
				} catch (e2) {
					continue;
				}
			}
			send(entry(names[i], st));
		}
		ok();
	} else if (cmd === "stat") {
		try {
			st = fs.statSync(a);
		} catch (e3) {
			fail(e3);
			return;
		}
		send(entry(a.substring(a.lastIndexOf("/") + 1), st));
		ok();
	} else if (cmd === "get" || cmd === "put") {
		// Both copy the first path to the second: get brings a file here, put sends one there.
		copyFile(a, b, after);
	} else if (cmd === "mkdir") {
		change(a, function() {
			fs.mkdirSync(a, 493);
			likeParent(a);
		}, after);
	} else if (cmd === "rmdir") {
		change(a, function() {
			fs.rmdirSync(a);
		}, after);
	} else if (cmd === "rm") {
		change(a, function() {
			fs.unlinkSync(a);
		}, after);
	} else if (cmd === "mv") {
		change(b, function() {
			fs.renameSync(a, b);
		}, after);
	} else {
		send(["err", "usage", "unknown request " + cmd]);
		next();
	}
}

// One request at a time, in the order they came.
function next() {
	busy = false;
	if (lines.length) {
		busy = true;
		var f = lines.shift().split("\t");
		for (var i = 0; i < f.length; i++) {
			f[i] = unesc(f[i]);
		}
		run(f);
	}
}

input.setEncoding("utf8");
input.on("data", function(d) {
	text += d;
	var at;
	while ((at = text.indexOf("\n")) >= 0) {
		lines.push(text.substring(0, at).replace(/\r$/, ""));
		text = text.substring(at + 1);
	}
	if (!busy) {
		next();
	}
});
input.on("end", function() {
	process.exit(0);
});
output.on("error", function() {
	process.exit(0);
});
