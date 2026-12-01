import { useEffect } from 'react';
import type { AppProps } from 'next/app';
import Head from 'next/head';
import '../styles/globals.css';
import { applyAppearance, readStoredAppearance } from '../utils/theme';

export default function App({ Component, pageProps }: AppProps) {
  useEffect(() => {
    applyAppearance(readStoredAppearance());
  }, []);

  return (
    <>
      <Head>
        <meta name="viewport" content="width=device-width, initial-scale=1.0" />
      </Head>
      <Component {...pageProps} />
    </>
  );
}
