/**
* Fork (Zebrunner): the reasons of a status of a device that STF sets itself (statusReason of the
* device). A status without a reason is set by an admin (PUT /api/v1/devices/{serial}), a node
* (PUT /api/v1/nodes/self/devices/{serial}) or the device units, and stays until they change it.
**/

// Unhealthy: the device did not answer a reservation (the 504 of POST /api/v1/user/devices). Its
// unit clears it by answering anything of its group (JoinGroupMessage, LeaveGroupMessage).
export const NOT_RESPONDING = 'not-responding'

export default {NOT_RESPONDING}
