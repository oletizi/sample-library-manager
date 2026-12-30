import {HoldRule} from "@/manager/holding/rules"

export const [hold, release] = [true, false].map(held => (folder: string): HoldRule => ({folder, held}))
