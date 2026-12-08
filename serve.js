#!/usr/bin/env node
// Zero-dependency static server for the Nuzhub Risk prototype.
// Usage: node serve.js [port]   (default 8080), then open http://localhost:8080
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, 'dist');
const port = Number(process.argv[2] || process.env.PORT || 8080);
const types = {
	'.html': 'text/html; charset=utf-8',
	'.js': 'text/javascript; charset=utf-8',
	'.css': 'text/css; charset=utf-8',
	'.json': 'application/json',
	'.png': 'image/png',
	'.gif': 'image/gif',
	'.jpg': 'image/jpeg',
	'.svg': 'image/svg+xml',
	'.lua': 'text/plain; charset=utf-8',
};

http.createServer((req, res) => {
	let urlPath = decodeURIComponent(req.url.split('?')[0]);
	if (urlPath.endsWith('/')) urlPath += 'index.html';
	const file = path.resolve(root, '.' + urlPath);
	if (!file.startsWith(root)) {
		res.writeHead(403);
		return res.end('Forbidden');
	}
	fs.readFile(file, (err, data) => {
		if (err) {
			res.writeHead(404);
			return res.end('Not found');
		}
		res.writeHead(200, {'Content-Type': types[path.extname(file)] || 'application/octet-stream'});
		res.end(data);
	});
}).listen(port, () => {
	console.log(`Nuzhub Risk running at http://localhost:${port}`);
});
