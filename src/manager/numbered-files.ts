/** Many files that are kept under numbers for a time, in folders of a size that sample libraries have too. A disk can be slow with larger ones. */
import path from "node:path"

/** The most files that any folder of this kind gets. */
export const FILES_PER_FOLDER = 250

const folderOf = (dir: string, index: number): string => path.join(dir, `${Math.floor(index / FILES_PER_FOLDER)}`)

/** Where the file with this number is. Its folder is one of `numberedFolders`. */
export const numberedFile = (dir: string, index: number): string => path.join(folderOf(dir, index), `${index}`)

/** The folders for the files with the numbers below this one. */
export const numberedFolders = (dir: string, count: number): readonly string[] =>
    Array.from({length: Math.ceil(count / FILES_PER_FOLDER)}, (_, number) => folderOf(dir, number * FILES_PER_FOLDER))
