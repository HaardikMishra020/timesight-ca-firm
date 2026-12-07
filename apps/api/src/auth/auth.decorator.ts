import { SetMetadata } from '@nestjs/common';

export const PUBLIC_ROUTE = 'timesight:public';
export const REQUIRED_ROLE = 'timesight:role';
export const PublicRoute = () => SetMetadata(PUBLIC_ROUTE, true);
export const RequireRole = (role: 'owner' | 'admin') => SetMetadata(REQUIRED_ROLE, role);

