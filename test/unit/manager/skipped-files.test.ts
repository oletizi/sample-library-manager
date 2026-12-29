import {isSkippedFile, isSkippedFolder} from "@/manager/skipped-files"

describe('the names that are skipped', () => {
    it.each(['.DS_Store', '._kick.wav', '._', 'Thumbs.db', 'desktop.ini', 'kick.wav.asd', 'Kick.asd', 'pack.db-conch', '.metadata',
        'loop.wav.reapeaks', 'loop.pkf', 'loop.sfk'])('each file on the list, in any case: %s', name => {
        for (const spelled of [name, name.toLowerCase(), name.toUpperCase()]) {
            expect({spelled, isSkipped: isSkippedFile(spelled)}).toEqual({spelled, isSkipped: true})
            expect({spelled, isSkipped: isSkippedFolder(spelled)}).toEqual({spelled, isSkipped: false})
        }
    })

    it.each(['Ableton Project Info', 'Ableton Folder Info', 'PAResources'])('each folder on the list, in any case: %s', name => {
        for (const spelled of [name, name.toLowerCase(), name.toUpperCase()]) {
            expect({spelled, isSkipped: isSkippedFolder(spelled)}).toEqual({spelled, isSkipped: true})
            expect({spelled, isSkipped: isSkippedFile(spelled)}).toEqual({spelled, isSkipped: false})
        }
    })

    it.each(['kick.asd.wav', '_kick.wav', '.kick.wav', 'asd', 'kickasd', 'kick.asdf', 'my desktop.ini', 'Thumbs.db.wav', 'x.metadata',
        'metadata', 'db-conch', 'reapeaks.wav', '', 'Ableton Project Info 2', 'PAResources.wav'])('similar names are not: %j', name => {
        expect([isSkippedFile(name), isSkippedFolder(name)]).toEqual([false, false])
    })

    it.each(['a.adg', 'a.alc', 'a.als', 'a.nki', 'a.nkm', 'a.nkx', 'a.nbkt', 'a.mxgrp', 'a.mxsnd', 'a.ncw', 'a.aif', 'a.rex', 'a.mid',
        'manual.pdf', 'cover.png', 'read me.txt', 'a.db'])('content is not: %s', name => {
        expect([isSkippedFile(name), isSkippedFolder(name)]).toEqual([false, false])
    })
})
