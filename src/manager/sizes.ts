/** Sizes as owners read them. */

/** In the units of the Finder, where 1 KB is 1000 bytes. */
export function sizeText(bytes: number): string {
    const units = ['bytes', 'KB', 'MB', 'GB', 'TB']
    const unit = Math.min(units.length - 1, Math.floor(Math.log10(Math.max(bytes, 1)) / 3))
    return `${unit === 0 ? bytes : (bytes / 1000 ** unit).toFixed(1)} ${units[unit]}`
}
