import { useEffect, useState } from 'react';

/**
 * False until the page's scripts run. Keep the button of a form with a password
 * disabled until then: a browser without our scripts would send the form itself,
 * with the password in the web address.
 */
export function useScriptsReady(): boolean {
  const [ready, setReady] = useState(false);
  useEffect(() => setReady(true), []);
  return ready;
}
