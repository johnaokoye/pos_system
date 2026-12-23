import net from 'net';

// A throwaway SMTP server in the test process that keeps what it's sent:
// { mails: [{ to, body }], port, close }.
export function fakeSmtp() {
  const mails = [];
  const server = net.createServer(sock => {
    let data = false, buf = '', cur = null;
    sock.write('220 test ESMTP\r\n');
    sock.on('data', chunk => {
      buf += chunk.toString('utf8');
      let i;
      while (true) {
        if (data) {
          i = buf.indexOf('\r\n.\r\n');
          if (i < 0) return;
          // Quoted-printable decoded, so phrases aren't split by soft line breaks.
          cur.body = Buffer.from(buf.slice(0, i).replace(/=\r\n/g, '').replace(/=([0-9A-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16))), 'latin1').toString('utf8'); buf = buf.slice(i + 5); data = false;
          mails.push(cur); sock.write('250 OK\r\n');
          continue;
        }
        i = buf.indexOf('\r\n');
        if (i < 0) return;
        const line = buf.slice(0, i); buf = buf.slice(i + 2);
        const cmd = line.slice(0, 4).toUpperCase();
        if (cmd === 'EHLO' || cmd === 'HELO') sock.write('250 test\r\n');
        else if (cmd === 'MAIL') { cur = { to: [] }; sock.write('250 OK\r\n'); }
        else if (cmd === 'RCPT') { cur.to.push(line.replace(/.*<|>.*/g, '')); sock.write('250 OK\r\n'); }
        else if (cmd === 'DATA') { data = true; sock.write('354 go\r\n'); }
        else if (cmd === 'QUIT') { sock.end('221 bye\r\n'); return; }
        else sock.write('250 OK\r\n');
      }
    });
  });
  return new Promise(r => server.listen(0, '127.0.0.1', () => r({ mails, port: server.address().port, close: () => server.close() })));
}
