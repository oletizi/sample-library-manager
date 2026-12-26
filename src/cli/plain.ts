/** A name must not be able to send escape codes to the terminal. */
export function plain(line: string): string {
    return line.replace(/[\u0000-\u001f\u007f-\u009f]/g, '?')
}
