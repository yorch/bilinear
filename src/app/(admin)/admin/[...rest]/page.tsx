import { notFound } from 'next/navigation';

/**
 * Unknown console URLs. Without this they fall through to the `[workspace]`
 * route as a workspace called "admin" and bounce the visitor home.
 */
export default function AdminUnknownPage() {
  notFound();
}
