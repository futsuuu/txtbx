export class Source extends EventTarget {
  static connections: Array<Source> = [];
  closed = false;
  onerror?: (event: Event) => void;
  onopen?: (event: Event) => void;

  constructor(readonly url: string) {
    super();
    Source.connections.push(this);
  }

  close() {
    this.closed = true;
  }

  frame(type: string, lastEventId: string, data: unknown) {
    this.dispatchEvent(new MessageEvent(type, { lastEventId, data: JSON.stringify(data) }));
  }
}
