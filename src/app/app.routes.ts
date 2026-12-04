import { Routes } from '@angular/router';

export const routes: Routes = [
  {
    path: '',
    title: 'Rail Rush',
    loadComponent: () => import('./pages/game/game').then((m) => m.Game),
  },
  { path: '**', redirectTo: '' },
];
