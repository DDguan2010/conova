package com.conova.music;

import static org.junit.Assert.*;
import androidx.test.core.app.ActivityScenario;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import com.getcapacitor.JSObject;
import com.getcapacitor.PluginCall;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.Test;
import org.junit.runner.RunWith;

@RunWith(AndroidJUnit4.class)
public class QishuiLoginTest {
    static final class Call extends PluginCall {
        final CountDownLatch finished = new CountDownLatch(1);
        JSObject response;
        String failure;
        Call(JSObject input) { super(null, "ConovaNative", "test", "qishui", input); }
        @Override public void resolve(JSObject result) { response = result; finished.countDown(); }
        @Override public void reject(String error) { failure = error; finished.countDown(); }
        JSObject result() throws Exception {
            assertTrue("WebView response timed out", finished.await(25, TimeUnit.SECONDS));
            assertNull(failure);
            return response;
        }
    }

    @Test public void isolatedPageRendersVerificationAndResumesTheSameLogin() throws Exception {
        String source = NativeNetwork.read(InstrumentationRegistry.getInstrumentation().getTargetContext()
            .getAssets().open("public/qishui-passport.js"));
        // Use the actual bundled code and a local stand-in for the remote widget
        // so CI never signs in to a real account or needs an SMS code.
        String fixture = """
            ;window._SdkGlueInit=()=>{window.bdms={init(){}}}
            const append=document.head.appendChild.bind(document.head)
            document.head.appendChild=node=>{
              if(node.tagName!=='SCRIPT') return append(node)
              window.ucWebSecondVerify=opts=>{
                if(typeof window.Capacitor!=='undefined' || window.ReactDOM.render==null ||
                   location.origin!=='https://api.qishui.com') throw new Error()
                setTimeout(()=>opts.verifyFinishCallback({status:true}),250)
              }
              setTimeout(node.onload,1)
            }
            window.fetch=async address=>{
              const url=new URL(address,location.origin)
              let reply={status_code:0}
              if(url.pathname.includes('check_qrconnect')){
                if(!url.searchParams.has('isResend')){
                  reply={data:{error_code:2046,url:'https://auth.zijieapi.com/example.js'}}
                }else{
                  document.cookie='test_cookie=fixture;Secure;Path=/'
                  reply={data:{status:'confirmed'}}
                }
              }
              return new Response(JSON.stringify(reply))
            }
            """;
        try (ActivityScenario<MainActivity> scene = ActivityScenario.launch(MainActivity.class)) {
            AtomicReference<QishuiLogin> ref = new AtomicReference<>();
            try {
                Call start = new Call(new JSObject());
                scene.onActivity(activity -> {
                    ref.set(new QishuiLogin(activity));
                    ref.get().start(start, source + fixture);
                });
                String id = start.result().getString("id");
                assertNotNull(id);
                JSObject args = new JSObject().put("id", id).put("input", new JSObject()
                    .put("address", "https://api.qishui.com/passport/web/check_qrconnect/")
                    .put("headers", new JSObject()).put("body", "token=fixture"));
                Call first = new Call(args);
                scene.onActivity(activity -> ref.get().request(first));
                assertTrue(first.result().optBoolean("verifying"));
                JSObject response;
                long until = android.os.SystemClock.elapsedRealtime() + 10000;
                do {
                    Thread.sleep(350);
                    Call poll = new Call(args);
                    scene.onActivity(activity -> ref.get().request(poll));
                    response = poll.result();
                } while (response.optBoolean("verifying") && android.os.SystemClock.elapsedRealtime() < until);
                assertEquals("confirmed", response.getJSONObject("data").getJSONObject("data").getString("status"));
                assertTrue(response.getJSONArray("cookies").toString().contains("test_cookie=fixture"));
            } finally {
                scene.onActivity(activity -> { if (ref.get() != null) ref.get().close(); });
            }
        }
    }
}
