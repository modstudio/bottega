// concern: board-relay-delivery-port
/** Harness-neutral delivery boundary for one batched board relay notice. */

type BoardRelayDelivery = { session: string; notice: string }
export type BoardRelayDeliveryStatus =
  | 'delivered'
  | 'held'
  | 'denied'
  | 'expired'
  | 'no-status'
  | 'socket-error'

export type BoardRelayDeliveryPort = {
  deliver(input: BoardRelayDelivery): Promise<BoardRelayDeliveryStatus>
}
