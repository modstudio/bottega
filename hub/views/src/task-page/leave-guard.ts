import { createContext, useContext } from 'react'

/** Runs a move to another task only once an unsaved edit has been kept or discarded. */
export const LeaveGuard = createContext<(then: () => void) => void>((then) => then())

export const useLeaveGuard = () => useContext(LeaveGuard)
