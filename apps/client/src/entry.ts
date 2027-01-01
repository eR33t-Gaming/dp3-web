import './style.css';
import './lobby.css';
import './identity.css';
import './ui/hud/match.css';

// A shared player link must work on a phone without starting the renderer or joining a room.
if (location.pathname.startsWith('/player/')) {
  document.body.replaceChildren();
  void import('./career.js');
} else {
  void import('./main.js');
}
