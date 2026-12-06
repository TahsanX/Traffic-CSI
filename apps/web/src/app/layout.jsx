import './globals.css';

export const metadata = {
  title: 'Factory Floor Traffic & Bay Interlock — Operator Console',
  description:
    'Live operator console for an event-driven factory junction controller: signal state, queues, manual override and audit history.',
};

export default function RootLayout({ children }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
