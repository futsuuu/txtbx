export class Source extends EventTarget {
  static connections: Array<Source> = [];
  static readonly CLOSED = 2;
  readyState = 0;
  closed = false;
  onerror?: (event: Event) => void;
  onopen?: (event: Event) => void;

  constructor(readonly url: string) {
    super();
    Source.connections.push(this);
  }

  close() {
    this.closed = true;
    this.readyState = Source.CLOSED;
  }

  frame(type: string, lastEventId: string, data: unknown) {
    this.dispatchEvent(new MessageEvent(type, { lastEventId, data: JSON.stringify(data) }));
  }
}
