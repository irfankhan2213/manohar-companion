import React, { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { Bell, CheckCheck, ExternalLink, Image as ImageIcon, X } from 'lucide-react';
import { api } from '../../api/index.js';
import { useAppStore } from '../../app/store.js';
import { Sheet } from './Sheet.js';
import type { Notification as AppNotification } from '@saas/shared';

export const NotificationBell: React.FC = () => {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { currentCompanyId, currentUser } = useAppStore();
  const [open, setOpen] = useState(false);
  const [previewPhoto, setPreviewPhoto] = useState<string | null>(null);

  const seenNotificationIds = React.useRef<Set<string>>(new Set());
  const initialLoadRef = React.useRef<boolean>(true);

  // Reset seen notifications tracker when switching logged-in users
  React.useEffect(() => {
    seenNotificationIds.current.clear();
    initialLoadRef.current = true;
  }, [currentUser?.id]);

  // Close photo lightbox on Escape key
  React.useEffect(() => {
    if (!previewPhoto) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setPreviewPhoto(null);
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [previewPhoto]);

  const { data: rawNotifications = [] } = useQuery({
    queryKey: ['notifications', currentCompanyId, currentUser?.id],
    queryFn: () => api.notifications.list(currentUser?.id, currentCompanyId),
    enabled: Boolean(currentUser?.id),
    refetchInterval: 5000,
  });

  // Strictly isolate notifications to the currently logged-in user
  const notifications = React.useMemo(
    () =>
      currentUser?.id
        ? rawNotifications.filter((n) => n.userId === currentUser.id)
        : rawNotifications,
    [rawNotifications, currentUser?.id]
  );

  // Watch for incoming new notifications and trigger native Android/Web popup notifications
  React.useEffect(() => {
    if (!notifications || notifications.length === 0) return;

    if (initialLoadRef.current) {
      notifications.forEach((n) => seenNotificationIds.current.add(n.id));
      initialLoadRef.current = false;
      return;
    }

    const newUnreadNotifications = notifications.filter(
      (n) => !n.read && !seenNotificationIds.current.has(n.id)
    );

    for (const n of newUnreadNotifications) {
      seenNotificationIds.current.add(n.id);
      const actionPath = n.challanId ? `/challans/${n.challanId}` : n.taskId ? '/tasks' : '';

      // 1. Android Native Popup Notification (via WebView bridge)
      if (typeof window !== 'undefined' && (window as any).AndroidBridge?.showNotification) {
        try {
          (window as any).AndroidBridge.showNotification(n.title, n.body, actionPath);
        } catch (err) {
          console.error('AndroidBridge notification error', err);
        }
      } else if (
        typeof window !== 'undefined' &&
        'Notification' in window &&
        Notification.permission === 'granted'
      ) {
        // 2. Web Notification API (PWA / Chrome on Android)
        try {
          new Notification(n.title, {
            body: n.body,
            icon: '/icon-192.png',
            data: { url: actionPath },
          });
        } catch (err) {
          console.error('Web notification error', err);
        }
      }
    }
  }, [notifications]);

  const handleTestNotification = () => {
    const title = 'Test Alert: Manohar Traders';
    const message = 'Native Android popup notification is working perfectly!';
    if (typeof window !== 'undefined' && (window as any).AndroidBridge?.showNotification) {
      (window as any).AndroidBridge.showNotification(title, message, '/challans');
    } else if (typeof window !== 'undefined' && 'Notification' in window) {
      if (Notification.permission === 'granted') {
        new Notification(title, { body: message, icon: '/icon-192.png' });
      } else {
        Notification.requestPermission().then((perm) => {
          if (perm === 'granted') {
            new Notification(title, { body: message, icon: '/icon-192.png' });
          }
        });
      }
    }
  };

  const unreadCount = notifications.filter((n) => !n.read).length;

  const markReadMutation = useMutation({
    mutationFn: (id: string) => api.notifications.markAsRead(id),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['notifications'] });
    },
  });

  const markAllReadMutation = useMutation({
    mutationFn: () => api.notifications.markAllAsRead(currentUser?.id),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['notifications'] });
    },
  });

  const handleOpenNotification = (n: AppNotification) => {
    if (!n.read) {
      markReadMutation.mutate(n.id);
    }
    if (n.challanId) {
      setOpen(false);
      navigate(`/challans/${n.challanId}`);
    } else if (n.taskId) {
      setOpen(false);
      navigate('/tasks');
    }
  };

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        aria-label="Notifications"
        className="relative p-2 rounded-xl text-label-2 hover:text-label hover:bg-fill/60 active:scale-95 transition-[transform,color,background-color] duration-150 ease-out motion-reduce:transition-none motion-reduce:transform-none shrink-0"
      >
        <Bell className="w-5 h-5 stroke-[2]" />
        {unreadCount > 0 && (
          <span className="absolute top-0.5 right-0.5 min-w-[18px] h-[18px] px-1 rounded-full bg-danger text-white text-[10px] font-bold flex items-center justify-center leading-none shadow-sm animate-pulse pointer-events-none">
            {unreadCount}
          </span>
        )}
      </button>

      {/* Notifications Sheet */}
      <Sheet
        open={open}
        onOpenChange={setOpen}
        title="Notifications"
        description="Task assignments and delivery updates"
      >
        <div className="flex flex-col gap-3 py-2">
          <div className="flex items-center justify-between pb-1 border-b border-separator/40">
            <span className="text-footnote font-semibold text-label-2">
              {unreadCount > 0 ? `${unreadCount} unread` : 'All caught up'}
            </span>
            <div className="flex items-center gap-3">
              <button
                type="button"
                onClick={handleTestNotification}
                className="text-footnote font-semibold text-accent flex items-center gap-1 hover:underline active:scale-95 transition-transform duration-150 ease-out motion-reduce:transition-none motion-reduce:transform-none"
              >
                <Bell className="w-3.5 h-3.5" />
                <span>Test Popup</span>
              </button>
              {unreadCount > 0 && (
                <button
                  type="button"
                  onClick={() => markAllReadMutation.mutate()}
                  className="text-footnote font-semibold text-label-2 flex items-center gap-1 hover:underline active:scale-95 transition-transform duration-150 ease-out motion-reduce:transition-none motion-reduce:transform-none"
                >
                  <CheckCheck className="w-3.5 h-3.5" />
                  <span>Mark all read</span>
                </button>
              )}
            </div>
          </div>

          {notifications.length === 0 ? (
            <div className="p-8 text-center text-label-2 text-subhead flex flex-col items-center gap-2">
              <Bell className="w-8 h-8 text-label-3" />
              <span>No notifications yet</span>
            </div>
          ) : (
            <div className="flex flex-col gap-2.5 max-h-[60vh] overflow-y-auto">
              {notifications.map((n) => (
                <div
                  key={n.id}
                  role="button"
                  tabIndex={0}
                  onClick={() => handleOpenNotification(n)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      handleOpenNotification(n);
                    }
                  }}
                  className={`p-3.5 rounded-xl border text-left cursor-pointer active:scale-[0.99] transition-[transform,background-color,border-color,box-shadow] duration-150 ease-out motion-reduce:transition-none motion-reduce:transform-none flex flex-col gap-2 ${
                    n.read
                      ? 'bg-surface border-separator/50 text-label-2'
                      : 'bg-accent-soft/40 border-accent/30 text-label shadow-sm'
                  }`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex items-center gap-2">
                      {!n.read && (
                        <span className="w-2 h-2 rounded-full bg-accent shrink-0" />
                      )}
                      <span className="text-subhead font-semibold text-label">
                        {n.title}
                      </span>
                    </div>
                    <span className="text-caption text-label-3 shrink-0">
                      {new Date(n.createdAt).toLocaleTimeString([], {
                        hour: '2-digit',
                        minute: '2-digit',
                      })}
                    </span>
                  </div>

                  <p className="text-footnote leading-relaxed text-label">
                    {n.body}
                  </p>

                  {/* Attached Photo Preview Thumbnail */}
                  {n.photoUrl && (
                    <button
                      type="button"
                      aria-label="View attached task photo"
                      className="relative rounded-lg overflow-hidden border border-separator/60 w-fit max-w-[200px] h-24 bg-fill/40 group mt-1"
                      onClick={(e) => {
                        e.stopPropagation();
                        setPreviewPhoto(n.photoUrl!);
                      }}
                    >
                      <img
                        src={n.photoUrl}
                        alt="Task attachment"
                        className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-200 ease-out motion-reduce:transition-none motion-reduce:transform-none"
                      />
                      <div className="absolute inset-0 bg-black/20 opacity-0 group-hover:opacity-100 transition-opacity duration-150 ease-out flex items-center justify-center text-white motion-reduce:transition-none">
                        <ImageIcon className="w-4 h-4" />
                      </div>
                    </button>
                  )}

                  {n.challanId && (
                    <div className="flex items-center gap-1 text-accent text-caption font-semibold mt-0.5">
                      <ExternalLink className="w-3.5 h-3.5" />
                      <span>Open Delivery Challan</span>
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      </Sheet>

      {/* Enlarged Photo Lightbox Modal */}
      {previewPhoto && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Attached Task Photo"
          className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4 animate-fade-in"
          onClick={() => setPreviewPhoto(null)}
        >
          <div
            className="relative max-w-lg w-full bg-surface rounded-2xl overflow-hidden shadow-2xl p-2"
            onClick={(e) => e.stopPropagation()}
          >
            <button
              type="button"
              onClick={() => setPreviewPhoto(null)}
              className="absolute top-3 right-3 w-8 h-8 rounded-full bg-black/60 text-white flex items-center justify-center hover:bg-black/80 active:scale-90 transition-[transform,background-color] duration-150 ease-out motion-reduce:transition-none motion-reduce:transform-none z-10"
              aria-label="Close photo"
            >
              <X className="w-4 h-4" />
            </button>
            <img
              src={previewPhoto}
              alt="Enlarged preview"
              className="w-full h-auto max-h-[75vh] object-contain rounded-xl"
            />
            <div className="p-3 text-center text-subhead font-semibold text-label">
              Attached Task Photo
            </div>
          </div>
        </div>
      )}
    </>
  );
};
