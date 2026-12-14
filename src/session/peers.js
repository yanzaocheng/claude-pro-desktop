// The session's PeerNode (a part of SessionKernel, see kernel.js, which puts these methods on it): how the console
// reaches the session's live view (see remote/peers.js), and the session's name.

import path from 'node:path';
import { PeerNode, cleanName } from '../remote/peers.js';

export const peerMethods = {
  // Register this session so that the console reaches its live view and lists it. Not in the tests, which drive the
  // session themselves.
  async startPeer() {
    if (this.driven) return;
    try {
      const peer = new PeerNode({
        cwd: this.cwd,
        name: this.flags.restart?.peerName,
        id: this.flags.restart?.peerId,
        getStatus: () => this.liveStatus(),
        live: { feed: this.liveFeed, command: (type, body) => this.pageCommand(type, body), image: (n) => this.liveImage(n) },
      });
      await peer.start();
      if (this.exiting) peer.close();
      else this.peers = peer;
    } catch (e) {
      this.peers = null;
      this.notice(`The console cannot reach this session: ${e.message}`, 'warn');
    }
  },

  // This session's name.
  peerLabel() { return this.peers?.name || this.sessionName || cleanName(path.basename(this.cwd)) || 'claude-pro'; },

  // /rename: the session's name, and the conversation's title (the session list, /resume) instead of the topic.
  // Returns the name it got: name-2... when another running session has it.
  renameSession(name) {
    const clean = cleanName(name);
    const got = this.peers ? this.peers.setName(clean) : (this.sessionName = clean);
    this.customTitle = got;
    this.store.setName(got);
    this.changed();
    return got;
  },

  // (No messages between sessions in the desktop client: an @name is a file or plain text, nothing is answered.)
  sendTypedToPeer() { return false; },
  async peerMentions() { return []; },
  peerSuggestions() { return { items: [] }; },
  answerPeers() { this.turnPeers.splice(0); },
};
