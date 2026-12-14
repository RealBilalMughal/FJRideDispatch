import { lazy } from 'react'
import { Navigate, Route, Routes } from 'react-router-dom'
import ProtectedRoute from './components/ProtectedRoute'
import Layout from './components/Layout'
import Login from './pages/Login'

// Route pages are code-split so heavy deps stay out of the initial bundle.
const DriverLogin    = lazy(() => import('./pages/DriverLogin'))
const DriverOdometer = lazy(() => import('./pages/DriverOdometer'))
const Dashboard = lazy(() => import('./pages/Dashboard'))
const Rides = lazy(() => import('./pages/Rides'))
const RidePlan = lazy(() => import('./pages/RidePlan'))
const VehicleBoard = lazy(() => import('./pages/VehicleBoard'))
const Tracker = lazy(() => import('./pages/Tracker'))
const Reports = lazy(() => import('./pages/Reports'))
const Crew = lazy(() => import('./pages/Crew'))
const Flights = lazy(() => import('./pages/Flights'))
const Vendors = lazy(() => import('./pages/Vendors'))
const Drivers = lazy(() => import('./pages/Drivers'))
const Vehicles = lazy(() => import('./pages/Vehicles'))
const Users = lazy(() => import('./pages/Users'))
const RoleAccess = lazy(() => import('./pages/RoleAccess'))
const Settings = lazy(() => import('./pages/Settings'))
const Odometer = lazy(() => import('./pages/Odometer'))
const CrewMap = lazy(() => import('./pages/CrewMap'))
const SmartPlanner = lazy(() => import('./pages/SmartPlanner'))
const RoutePlannerManual = lazy(() => import('./pages/RoutePlannerManual'))
const Profile = lazy(() => import('./pages/Profile'))
const DriverPublicProfile = lazy(() => import('./pages/DriverPublicProfile'))

export default function App() {
  return (
    <Routes>
      <Route path="/login" element={<Login />} />
      <Route path="/driver-login" element={<DriverLogin />} />

      {/* Public route — no auth needed, opened when a driver QR code is scanned */}
      <Route path="/d/:refNo" element={<DriverPublicProfile />} />

      <Route element={<ProtectedRoute />}>
        {/* Driver-only route — no sidebar, full-page form */}
        <Route path="driver" element={<DriverOdometer />} />

        <Route element={<Layout />}>
          <Route index element={<Dashboard />} />
          <Route path="rides" element={<Rides />} />
          <Route path="ride-plan" element={<RidePlan />} />
          <Route path="vehicle-board" element={<VehicleBoard />} />
          <Route path="tracker" element={<Tracker />} />
          <Route path="reports" element={<Reports />} />
          <Route path="crew" element={<Crew />} />
          <Route path="crew-map" element={<CrewMap />} />
          <Route path="flights" element={<Flights />} />
          <Route path="vendors" element={<Vendors />} />
          <Route path="drivers" element={<Drivers />} />
          <Route path="vehicles" element={<Vehicles />} />
          <Route path="users" element={<Users />} />
          <Route path="role-access" element={<RoleAccess />} />
          <Route path="settings" element={<Settings />} />
          <Route path="odometer" element={<Odometer />} />
          <Route path="smart-planner" element={<SmartPlanner />} />
          <Route path="route-planner-manual" element={<RoutePlannerManual />} />
          <Route path="profile" element={<Profile />} />
        </Route>
      </Route>

      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  )
}
