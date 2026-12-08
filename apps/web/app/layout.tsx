import './globals.css';

export const metadata = {
  title: 'Timesight | Firm workspace',
  description: 'Timesheet review and firm workload insights',
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
