import { Activity, useEffect, useState } from 'react'
import { BrowserRouter, Routes, Route, Navigate, useLocation } from 'react-router-dom'
import { AuthProvider, useAuth } from './context/AuthContext'
import Navbar from './components/Navbar'
import Login from './pages/Login'
import Dashboard from './pages/Dashboard'
import Browse from './pages/Browse'
import History from './pages/History'
import Cart from './pages/Cart'
import Settings from './pages/Settings'
import Log from './pages/Log'
import Admin from './pages/Admin'

const Spinner = () => (
  <div className="min-h-screen flex items-center justify-center bg-gray-950">
    <div className="w-8 h-8 rounded-full border-2 border-bw-blue border-t-transparent animate-spin" />
  </div>
)

function ProtectedRoute({ children }) {
  const { user, loading } = useAuth()
  const { pathname, search } = useLocation()
  if (loading) return <Spinner />
  const browseSearch = pathname === '/browse' && new URLSearchParams(search).has('open') ? search : ''
  return user ? children : <Navigate to="/login" replace state={{ browseSearch }} />
}

function AdminRoute({ children }) {
  const { user, loading } = useAuth()
  if (loading) return <Spinner />
  if (!user) return <Navigate to="/login" replace />
  return user.is_admin ? children : <Navigate to="/" replace />
}

function AppPages() {
  const location = useLocation()
  const browsing = /^\/browse\/?$/i.test(location.pathname)
  const [visitedBrowse, setVisitedBrowse] = useState(browsing)
  useEffect(() => {
    if (browsing) setVisitedBrowse(true)
  }, [browsing])

  return (
    <>
      {(browsing || visitedBrowse) && (
        <Activity mode={browsing ? 'visible' : 'hidden'}>
          <Routes location={browsing ? location : '/browse'}>
            <Route path="/browse" element={<Browse />} />
          </Routes>
        </Activity>
      )}
      <Routes>
        <Route path="/" element={<Dashboard />} />
        <Route path="/browse" element={null} />
        <Route path="/history" element={<History />} />
        <Route path="/cart" element={<Cart />} />
        <Route path="/settings" element={<Settings />} />
        <Route path="/log" element={<Log />} />
        <Route path="/admin" element={<AdminRoute><Admin /></AdminRoute>} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </>
  )
}

function AppRoutes() {
  const { user, loading } = useAuth()
  const { state } = useLocation()
  const afterLogin = typeof state?.browseSearch === 'string' && state.browseSearch.startsWith('?')
    ? { pathname: '/browse', search: state.browseSearch }
    : '/'

  if (loading) return <Spinner />

  return (
    <Routes>
      <Route path="/login" element={user ? <Navigate to={afterLogin} replace /> : <Login />} />
      <Route
        path="/*"
        element={
          <ProtectedRoute>
            <div className="h-screen flex flex-col bg-gray-950 text-white overflow-hidden">
              <a href="#main-content" className="sr-only focus:not-sr-only focus:absolute focus:top-2 focus:left-2 focus:z-50 focus:bg-bw-blue focus:text-white focus:px-3 focus:py-2 focus:rounded">
                Skip to main content
              </a>
              <Navbar />
              <main id="main-content" tabIndex={-1} className="flex-1 overflow-hidden">
                <AppPages key={user?.user_id} />
              </main>
            </div>
          </ProtectedRoute>
        }
      />
    </Routes>
  )
}

export default function App() {
  return (
    <BrowserRouter>
      <AuthProvider>
        <AppRoutes />
      </AuthProvider>
    </BrowserRouter>
  )
}
