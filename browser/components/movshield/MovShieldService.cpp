/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

#include "mozilla/MovShieldService.h"

#include "mozilla/ClearOnShutdown.h"
#include "mozilla/ErrorResult.h"
#include "mozilla/StaticPtr.h"
#include "mozilla/content_classifier_ffi.h"
#include "mozilla/dom/Promise.h"
#include "nsIGlobalObject.h"
#include "nsProxyRelease.h"
#include "nsThreadUtils.h"
#include "xpcpublic.h"

namespace mozilla {

static StaticRefPtr<MovShieldService> sMovShieldService;

NS_IMPL_ISUPPORTS(MovShieldService, nsIMovShield)

// static
already_AddRefed<MovShieldService> MovShieldService::GetSingleton() {
  MOZ_ASSERT(NS_IsMainThread());
  if (!sMovShieldService) {
    // adblock-rust needs a domain resolver before it parses any URL. Reuse
    // the content classifier's, which is backed by the eTLD service. Safe to
    // call more than once.
    (void)content_classifier_initialize_domain_resolver();
    sMovShieldService = new MovShieldService();
    ClearOnShutdown(&sMovShieldService);
  }
  return do_AddRef(sMovShieldService);
}

MovShieldService::~MovShieldService() {
  if (mEngine) {
    mov_shield_engine_destroy(mEngine);
    mEngine = nullptr;
  }
}

void MovShieldService::SwapEngine(MovShieldEngine* aEngine) {
  MOZ_ASSERT(NS_IsMainThread());
  MovShieldEngine* old = mEngine;
  mEngine = aEngine;
  if (old) {
    mov_shield_engine_destroy(old);
  }
}

NS_IMETHODIMP
MovShieldService::Load(const nsACString& aRules,
                       const nsACString& aTrustedRules,
                       const nsACString& aResources, JSContext* aCx,
                       dom::Promise** aResult) {
  MOZ_ASSERT(NS_IsMainThread());
  NS_ENSURE_ARG_POINTER(aResult);

  nsIGlobalObject* global = xpc::CurrentNativeGlobal(aCx);
  NS_ENSURE_TRUE(global, NS_ERROR_UNEXPECTED);

  ErrorResult result;
  RefPtr<dom::Promise> promise = dom::Promise::Create(global, result);
  if (NS_WARN_IF(result.Failed())) {
    return result.StealNSResult();
  }

  nsMainThreadPtrHandle<dom::Promise> handle(
      new nsMainThreadPtrHolder<dom::Promise>("MovShieldService::Load",
                                              promise));
  const uint32_t generation = ++mGeneration;
  nsCString rules(aRules);
  nsCString trustedRules(aTrustedRules);
  nsCString resources(aResources);

  // Parsing the lists takes a few hundred milliseconds, so it never runs on
  // the main thread.
  nsresult rv = NS_DispatchBackgroundTask(
      NS_NewRunnableFunction(
          "MovShieldService::Build",
          [self = RefPtr{this}, rules = std::move(rules),
           trustedRules = std::move(trustedRules),
           resources = std::move(resources), handle, generation]() {
            MovShieldEngine* engine = nullptr;
            nsresult buildRv = mov_shield_engine_from_lists(
                &rules, &trustedRules, &resources, &engine);

            nsresult dispatchRv = NS_DispatchToMainThread(NS_NewRunnableFunction(
                "MovShieldService::Built",
                [self, engine, buildRv, handle, generation]() {
                  if (NS_FAILED(buildRv) || !engine) {
                    handle->MaybeReject(NS_FAILED(buildRv) ? buildRv
                                                           : NS_ERROR_FAILURE);
                    return;
                  }
                  if (generation != self->mGeneration) {
                    // A newer load() started meanwhile; it wins.
                    mov_shield_engine_destroy(engine);
                    handle->MaybeResolve(false);
                    return;
                  }
                  self->SwapEngine(engine);
                  handle->MaybeResolve(true);
                }));
            if (NS_FAILED(dispatchRv) && engine) {
              // Shutting down: nobody will use it.
              mov_shield_engine_destroy(engine);
            }
          }),
      NS_DISPATCH_NORMAL);
  if (NS_FAILED(rv)) {
    promise->MaybeReject(rv);
  }

  promise.forget(aResult);
  return NS_OK;
}

NS_IMETHODIMP
MovShieldService::GetReady(bool* aReady) {
  MOZ_ASSERT(NS_IsMainThread());
  NS_ENSURE_ARG_POINTER(aReady);
  *aReady = !!mEngine;
  return NS_OK;
}

NS_IMETHODIMP
MovShieldService::CosmeticResources(const nsACString& aUrl,
                                    nsACString& aJson) {
  MOZ_ASSERT(NS_IsMainThread());
  aJson.Truncate();
  if (!mEngine) {
    return NS_ERROR_NOT_AVAILABLE;
  }
  return mov_shield_engine_url_cosmetic_resources(mEngine, &aUrl, &aJson);
}

NS_IMETHODIMP
MovShieldService::HiddenSelectors(const nsTArray<nsCString>& aClasses,
                                  const nsTArray<nsCString>& aIds,
                                  const nsTArray<nsCString>& aExceptions,
                                  nsTArray<nsCString>& aSelectors) {
  MOZ_ASSERT(NS_IsMainThread());
  aSelectors.Clear();
  if (!mEngine) {
    return NS_ERROR_NOT_AVAILABLE;
  }
  return mov_shield_engine_hidden_class_id_selectors(
      mEngine, &aClasses, &aIds, &aExceptions, &aSelectors);
}

}  // namespace mozilla
