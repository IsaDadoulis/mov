/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

#ifndef mozilla_MovShieldService_h
#define mozilla_MovShieldService_h

#include "mozilla/AlreadyAddRefed.h"
#include "mozilla/mov_shield_ffi.h"
#include "nsIMovShield.h"

namespace mozilla {

class MovShieldService final : public nsIMovShield {
 public:
  NS_DECL_THREADSAFE_ISUPPORTS
  NS_DECL_NSIMOVSHIELD

  static already_AddRefed<MovShieldService> GetSingleton();

 private:
  MovShieldService() = default;
  ~MovShieldService();

  // Main thread only. Takes ownership of aEngine and frees the old one.
  void SwapEngine(MovShieldEngine* aEngine);

  // Main thread only (after the hand-off from the build thread).
  MovShieldEngine* mEngine = nullptr;
  // Bumped by every load() so a slow, older build can't replace a newer one.
  uint32_t mGeneration = 0;
};

}  // namespace mozilla

#endif  // mozilla_MovShieldService_h
