/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Patrick and the Tessel contributors. See NOTICE. */
/* The worker ass-render.js starts (issue #241).  JASSUB's own worker loads
 * its .wasm with WebAssembly.instantiateStreaming(fetch(url)), and fetch()
 * can't read the files of an installed TV app.  An XMLHttpRequest can, so
 * both are replaced before the worker's code runs: fetch() hands over the
 * file's bytes, instantiateStreaming() compiles them.  The worker uses
 * fetch() for nothing else. */
self.fetch = function (url) {
    return new Promise(function (resolve, reject) {
        var x = new XMLHttpRequest();
        x.open('GET', url, true);
        x.responseType = 'arraybuffer';
        x.onload = function () {
            // status 0: a file of the app itself, read without a server
            if ((x.status === 200 || x.status === 0) && x.response) resolve({ tesselBytes: x.response });
            else reject(new Error('HTTP ' + x.status + ' reading ' + url));
        };
        x.onerror = function () { reject(new Error('could not read ' + url)); };
        x.send(null);
    });
};
WebAssembly.instantiateStreaming = function (source, imports) {
    return Promise.resolve(source).then(function (file) {
        return WebAssembly.instantiate(file.tesselBytes, imports);
    });
};
importScripts('jassub-worker.js');
